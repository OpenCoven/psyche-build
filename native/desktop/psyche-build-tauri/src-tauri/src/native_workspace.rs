//! Durable desktop workspace snapshots. The command wrappers at the end
//! check the caller before handing off to the path-based load and save functions.
//!
//! Start with `load_workspace_from_inner` for the normal read and its switch
//! to exclusive recovery. Follow `save_workspace_to_inner` for publication.
//! Initial creation and replacement have different recovery paths because only
//! a replacement can restore a previous snapshot. Keep the process mutex and
//! on-disk locks around the decisions that depend on their protected state.

#[cfg(test)]
use std::cell::RefCell;
#[cfg(any(test, not(unix)))]
use std::fs;
use std::fs::File;
#[cfg(not(unix))]
use std::fs::OpenOptions;
#[cfg(test)]
use std::io::Seek;
#[cfg(test)]
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::Value;

#[cfg(unix)]
use std::ffi::CString;
#[cfg(unix)]
use std::os::fd::AsRawFd;

mod secure_fs;
mod workspace_absent_marker;
mod workspace_artifact_io;
mod workspace_artifact_sweep;
mod workspace_paths;
mod workspace_publish;
mod workspace_recovery_initial;
mod workspace_recovery_pending;
mod workspace_recovery_prior;
mod workspace_restore;
#[cfg(test)]
mod workspace_test_hooks;

#[cfg(test)]
use workspace_test_hooks::*;

use workspace_absent_marker::{
    create_absent_rollback_marker_in, declare_absent_forward_commit, declare_absent_rollback,
};
use workspace_artifact_io::{
    read_bounded_workspace_file, read_workspace_artifact_bytes, verify_opened_workspace_artifact,
    verify_workspace_artifact_bytes,
};
use workspace_artifact_sweep::{
    cleanup_committed_rollback, cleanup_forward_rollback, cleanup_rollback_candidates,
    rollback_candidates_exist, validate_workspace_artifact_paths,
};
use workspace_recovery_initial::{
    durably_restore_initial_absence, resolve_initial_workspace_after_marker_failure,
};
use workspace_recovery_pending::{recover_pending_rollback_state, recover_pending_workspace};
use workspace_recovery_prior::{
    certify_prior_workspace_forward, resolve_prior_workspace_after_commit_failure,
};

#[cfg(test)]
use workspace_publish::open_temp_file;
use workspace_publish::{
    mark_rollback_committed_with, stage_and_publish_workspace, PublishedWorkspace,
};

#[cfg(test)]
use workspace_paths::{workspace_rollback_candidate_path, workspace_rollback_candidate_prefix};

#[cfg(test)]
use workspace_restore::{
    create_rollback_backup, create_rollback_backup_with, restore_workspace_backup,
    restore_workspace_backup_standalone,
};
use workspace_restore::{create_rollback_backup_in, restore_workspace_backup_in};

pub(crate) use workspace_paths::workspace_default_path;
use workspace_paths::{
    absent_rollback_marker_path, workspace_absent_rollback_committed_path,
    workspace_absent_rollback_pending_path, workspace_forward_rollback_path, workspace_lock_path,
    workspace_rollback_committed_path, workspace_rollback_pending_path,
};

#[cfg(unix)]
use secure_fs::{
    c_name, open_directory_component, open_directory_path_no_follow_optional,
    set_secure_directory_permissions_fd,
};
use secure_fs::{
    hard_link_workspace_path, open_existing_regular_file, open_workspace_lock, regular_file_exists,
    rename_workspace_path_in, unlink_workspace_path, verify_opened_regular_file,
};

const WORKSPACE_VERSION: i64 = 3;
const WORKSPACE_DOCUMENT_SIZE_LIMIT: u64 = 16 * 1024 * 1024;
const ABSENT_FORWARD_MARKER: &[u8] = b"psyche-workspace-forward-commit-v1\n";
const WORKSPACE_RECOVERY_DECISION_ATTEMPTS: usize = 3;

static WORKSPACE_IO_MUTEX: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WorkspaceRecoveryDecision {
    Rollback,
    Forward,
}

pub(crate) fn validate_workspace(value: &Value) -> Result<(), String> {
    let Some(object) = value.as_object() else {
        return Err("workspace document must be a JSON object".to_string());
    };

    match object.get("version").and_then(|version| version.as_i64()) {
        Some(WORKSPACE_VERSION) => {}
        Some(other) => {
            return Err(format!(
                "unsupported workspace version: {other} (expected {WORKSPACE_VERSION})"
            ))
        }
        None => return Err("workspace version must be the integer 3".to_string()),
    }

    for field in ["projects", "sessions", "paneLayouts"] {
        match object.get(field) {
            Some(Value::Array(_)) => {}
            Some(_) => return Err(format!("workspace field '{field}' must be an array")),
            None => return Err(format!("workspace field '{field}' is missing")),
        }
    }

    Ok(())
}

pub(crate) fn load_workspace_from(path: &Path) -> Result<Option<Value>, String> {
    load_workspace_from_inner(path, || Ok(()))
}

fn load_workspace_from_inner<F>(
    path: &Path,
    before_exclusive_recovery: F,
) -> Result<Option<Value>, String>
where
    F: FnOnce() -> Result<(), String>,
{
    let _process_lock = WORKSPACE_IO_MUTEX.lock();
    let Some(parent) = path.parent() else {
        return Err(format!(
            "workspace path has no parent directory: {}",
            path.display()
        ));
    };
    let Some(workspace_dir) = SecureWorkspaceDir::open_for_load(path)? else {
        return Ok(None);
    };
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("workspace path has no file name: {}", path.display()))?
        .to_string_lossy()
        .to_string();
    let pending_path = workspace_rollback_pending_path(parent, &file_name);
    let committed_path = workspace_rollback_committed_path(parent, &file_name);
    let absent_pending_path = workspace_absent_rollback_pending_path(parent, &file_name);
    let absent_committed_path = workspace_absent_rollback_committed_path(parent, &file_name);
    let forward_path = workspace_forward_rollback_path(parent, &file_name);

    let shared_lock = WorkspaceFileLock::shared(&workspace_dir, path)?;
    validate_workspace_artifact_paths(&workspace_dir, path, parent, &file_name)?;
    let requires_recovery =
        regular_file_exists(&workspace_dir, &pending_path, "workspace pending rollback")?
            || regular_file_exists(
                &workspace_dir,
                &absent_pending_path,
                "workspace absent pending rollback",
            )?
            || regular_file_exists(
                &workspace_dir,
                &committed_path,
                "workspace committed rollback",
            )?
            || regular_file_exists(
                &workspace_dir,
                &absent_committed_path,
                "workspace absent committed rollback",
            )?
            || regular_file_exists(&workspace_dir, &forward_path, "workspace forward rollback")?
            || rollback_candidates_exist(&workspace_dir, parent, &file_name)?;
    if !requires_recovery {
        return load_workspace_from_locked_in(&workspace_dir, path);
    }

    drop(shared_lock);
    before_exclusive_recovery()?;
    let _exclusive_lock = WorkspaceFileLock::exclusive(&workspace_dir, path)?;
    validate_workspace_artifact_paths(&workspace_dir, path, parent, &file_name)?;

    let mut sync_directory = sync_workspace_directory;
    recover_pending_rollback_state(
        &workspace_dir,
        path,
        parent,
        pending_path.as_path(),
        committed_path.as_path(),
        absent_pending_path.as_path(),
        absent_committed_path.as_path(),
        forward_path.as_path(),
        &mut sync_directory,
        &mut restore_workspace_backup_in,
        &mut rename_workspace_path_in,
    )?;
    cleanup_committed_rollback(
        &workspace_dir,
        committed_path.as_path(),
        parent,
        &mut sync_directory,
    )?;
    cleanup_committed_rollback(
        &workspace_dir,
        absent_committed_path.as_path(),
        parent,
        &mut sync_directory,
    )?;
    cleanup_forward_rollback(
        &workspace_dir,
        forward_path.as_path(),
        parent,
        &mut sync_directory,
    )?;
    cleanup_rollback_candidates(&workspace_dir, parent, &file_name, &mut sync_directory)?;
    load_workspace_from_locked_in(&workspace_dir, path)
}

fn load_workspace_from_locked_in(
    workspace_dir: &SecureWorkspaceDir,
    path: &Path,
) -> Result<Option<Value>, String> {
    match open_existing_regular_file(workspace_dir, path, "workspace", false)? {
        Some(mut file) => {
            let bytes = read_bounded_workspace_file(&mut file, path, "workspace")?;
            let value: Value = serde_json::from_slice(&bytes)
                .map_err(|e| format!("parse workspace '{}': {}", path.display(), e))?;
            validate_workspace(&value)
                .map_err(|e| format!("validate workspace '{}': {}", path.display(), e))?;
            Ok(Some(value))
        }
        None => Ok(None),
    }
}

pub(crate) fn save_workspace_to(path: &Path, value: &Value) -> Result<(), String> {
    save_workspace_to_inner(
        path,
        value,
        |_| Ok(()),
        |_| Ok(()),
        |_| Ok(()),
        sync_workspace_directory,
        restore_workspace_backup_in,
        create_rollback_backup_in,
        create_rollback_backup_in,
        rename_workspace_path_in,
    )
}

fn save_workspace_to_inner<F, L, K, G, H, I, J, M>(
    path: &Path,
    value: &Value,
    before_rename: F,
    before_publication: L,
    mut sync_created_directory: K,
    mut sync_parent_directory: G,
    mut restore_workspace_backup: H,
    create_rollback_backup: I,
    mut recreate_pending_rollback: J,
    mut rename_workspace_path: M,
) -> Result<(), String>
where
    F: FnOnce(&Path) -> Result<(), String>,
    L: FnOnce(&Path) -> Result<(), String>,
    K: FnMut(&Path) -> Result<(), String>,
    G: FnMut(&SecureWorkspaceDir, &Path) -> Result<(), String>,
    H: FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
    I: FnOnce(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
    J: FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
    M: FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
{
    validate_workspace(value)
        .map_err(|e| format!("validate workspace '{}': {}", path.display(), e))?;
    let bytes = serde_json::to_vec(value)
        .map_err(|e| format!("serialize workspace '{}': {}", path.display(), e))?;
    if bytes.len() as u64 > WORKSPACE_DOCUMENT_SIZE_LIMIT {
        return Err(format!(
            "workspace '{}' is too large: {} bytes (limit {})",
            path.display(),
            bytes.len(),
            WORKSPACE_DOCUMENT_SIZE_LIMIT
        ));
    }

    let parent = path
        .parent()
        .ok_or_else(|| format!("workspace path has no parent directory: {}", path.display()))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("workspace path has no file name: {}", path.display()))?
        .to_string_lossy()
        .to_string();
    let _process_lock = WORKSPACE_IO_MUTEX.lock();
    let workspace_dir = SecureWorkspaceDir::prepare_for_save(path, &mut sync_created_directory)?;

    let _file_lock = WorkspaceFileLock::exclusive(&workspace_dir, path)?;
    validate_workspace_artifact_paths(&workspace_dir, path, parent, &file_name)?;

    let pending_path = workspace_rollback_pending_path(parent, &file_name);
    let committed_path = workspace_rollback_committed_path(parent, &file_name);
    let absent_pending_path = workspace_absent_rollback_pending_path(parent, &file_name);
    let absent_committed_path = workspace_absent_rollback_committed_path(parent, &file_name);
    let forward_path = workspace_forward_rollback_path(parent, &file_name);

    recover_pending_rollback_state(
        &workspace_dir,
        path,
        parent,
        pending_path.as_path(),
        committed_path.as_path(),
        absent_pending_path.as_path(),
        absent_committed_path.as_path(),
        forward_path.as_path(),
        &mut sync_parent_directory,
        &mut restore_workspace_backup,
        &mut rename_workspace_path,
    )?;
    cleanup_committed_rollback(
        &workspace_dir,
        committed_path.as_path(),
        parent,
        &mut sync_parent_directory,
    )?;
    cleanup_committed_rollback(
        &workspace_dir,
        absent_committed_path.as_path(),
        parent,
        &mut sync_parent_directory,
    )?;
    cleanup_forward_rollback(
        &workspace_dir,
        forward_path.as_path(),
        parent,
        &mut sync_parent_directory,
    )?;
    cleanup_rollback_candidates(
        &workspace_dir,
        parent,
        &file_name,
        &mut sync_parent_directory,
    )?;
    validate_workspace_artifact_paths(&workspace_dir, path, parent, &file_name)?;

    let PublishedWorkspace {
        file: temp_file,
        had_workspace,
        pending_path: transaction_pending_path,
        committed_path: transaction_committed_path,
        prior_bytes: prior_workspace_bytes,
    } = stage_and_publish_workspace(
        &workspace_dir,
        path,
        parent,
        &file_name,
        &bytes,
        pending_path.as_path(),
        committed_path.as_path(),
        absent_pending_path.as_path(),
        absent_committed_path.as_path(),
        forward_path.as_path(),
        before_rename,
        before_publication,
        create_rollback_backup,
        &mut sync_parent_directory,
        &mut restore_workspace_backup,
        &mut rename_workspace_path,
    )?;

    let commit_result = mark_rollback_committed_with(
        &workspace_dir,
        path,
        transaction_pending_path,
        transaction_committed_path,
        parent,
        &mut sync_parent_directory,
        &mut restore_workspace_backup,
        &mut recreate_pending_rollback,
        &mut rename_workspace_path,
    );
    if had_workspace {
        return finish_prior_workspace_transaction(
            &workspace_dir,
            &temp_file,
            &bytes,
            prior_workspace_bytes
                .as_deref()
                .expect("existing workspace transaction must retain prior bytes"),
            path,
            parent,
            transaction_pending_path,
            transaction_committed_path,
            forward_path.as_path(),
            commit_result,
            &mut sync_parent_directory,
            &mut restore_workspace_backup,
            &mut recreate_pending_rollback,
        );
    }

    finish_initial_workspace_transaction(
        &workspace_dir,
        &temp_file,
        &bytes,
        path,
        parent,
        transaction_pending_path,
        transaction_committed_path,
        forward_path.as_path(),
        commit_result,
        &mut sync_parent_directory,
        &mut restore_workspace_backup,
        &mut rename_workspace_path,
    )
}

struct SecureWorkspaceDir {
    display_path: PathBuf,
    #[cfg(unix)]
    directory: File,
}

impl SecureWorkspaceDir {
    fn open_for_load(path: &Path) -> Result<Option<Self>, String> {
        let parent = path
            .parent()
            .ok_or_else(|| format!("workspace path has no parent directory: {}", path.display()))?;
        #[cfg(unix)]
        {
            if let Some((home, psyche, app)) = app_owned_workspace_directories(parent) {
                let home_dir = PinnedDirectory {
                    display_path: home.clone(),
                    directory: open_directory_path_no_follow(&home, "HOME")?,
                };
                let Some(psyche_dir) =
                    open_directory_component(&home_dir, &psyche, false, false, &mut |_| Ok(()))?
                else {
                    return Ok(None);
                };
                let Some(app_dir) =
                    open_directory_component(&psyche_dir, &app, false, false, &mut |_| Ok(()))?
                else {
                    return Ok(None);
                };
                return Ok(Some(Self {
                    display_path: parent.to_path_buf(),
                    directory: app_dir.directory,
                }));
            }
            match open_directory_path_no_follow_optional(parent, "workspace parent")? {
                Some(directory) => Ok(Some(Self {
                    display_path: parent.to_path_buf(),
                    directory,
                })),
                None => Ok(None),
            }
        }
        #[cfg(not(unix))]
        {
            match fs::symlink_metadata(parent) {
                Ok(metadata) if metadata.is_dir() => Ok(Some(Self {
                    display_path: parent.to_path_buf(),
                })),
                Ok(_) => Err(format!(
                    "workspace parent '{}' must be a directory",
                    parent.display()
                )),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(format!(
                    "inspect workspace parent '{}': {}",
                    parent.display(),
                    error
                )),
            }
        }
    }

    fn prepare_for_save(
        path: &Path,
        sync_created_directory: &mut impl FnMut(&Path) -> Result<(), String>,
    ) -> Result<Self, String> {
        let parent = path
            .parent()
            .ok_or_else(|| format!("workspace path has no parent directory: {}", path.display()))?;
        #[cfg(unix)]
        {
            if let Some((home, psyche, app)) = app_owned_workspace_directories(parent) {
                let home_dir = PinnedDirectory {
                    display_path: home.clone(),
                    directory: open_directory_path_no_follow(&home, "HOME")?,
                };
                let psyche_dir = open_directory_component(
                    &home_dir,
                    &psyche,
                    true,
                    true,
                    sync_created_directory,
                )?
                .ok_or_else(|| {
                    format!(
                        "app-owned workspace directory '{}' is missing",
                        psyche.display()
                    )
                })?;
                let app_dir = open_directory_component(
                    &psyche_dir,
                    &app,
                    true,
                    true,
                    sync_created_directory,
                )?
                .ok_or_else(|| format!("workspace parent '{}' is missing", parent.display()))?;
                return Ok(Self {
                    display_path: parent.to_path_buf(),
                    directory: app_dir.directory,
                });
            }

            let directory = open_directory_path_no_follow(parent, "workspace parent")?;
            set_secure_directory_permissions_fd(&directory, parent)?;
            directory.sync_all().map_err(|error| {
                format!(
                    "sync workspace directory permissions '{}': {}",
                    parent.display(),
                    error
                )
            })?;
            Ok(Self {
                display_path: parent.to_path_buf(),
                directory,
            })
        }
        #[cfg(not(unix))]
        {
            prepare_workspace_parent_fallback(path, sync_created_directory)?;
            Ok(Self {
                display_path: parent.to_path_buf(),
            })
        }
    }

    #[cfg(unix)]
    fn child_name(&self, path: &Path, context: &str) -> Result<CString, String> {
        if path.parent() != Some(self.display_path.as_path()) {
            return Err(format!(
                "{context} '{}' is outside pinned workspace directory '{}'",
                path.display(),
                self.display_path.display()
            ));
        }
        let name = path
            .file_name()
            .ok_or_else(|| format!("{context} '{}' has no file name", path.display()))?;
        c_name(name).map_err(|error| format!("{context} '{}': {error}", path.display()))
    }

    fn sync(&self) -> Result<(), String> {
        #[cfg(unix)]
        {
            return self.directory.sync_all().map_err(|error| {
                format!(
                    "sync workspace parent '{}': {}",
                    self.display_path.display(),
                    error
                )
            });
        }
        #[cfg(not(unix))]
        {
            Ok(())
        }
    }
}

#[cfg(unix)]
struct PinnedDirectory {
    display_path: PathBuf,
    directory: File,
}

#[cfg(unix)]
fn app_owned_workspace_directories(parent: &Path) -> Option<(PathBuf, PathBuf, PathBuf)> {
    if parent.file_name()? != "macos-app" {
        return None;
    }
    let psyche = parent.parent()?;
    if psyche.file_name()? != ".psyche" {
        return None;
    }
    let home = psyche.parent()?;
    Some((
        home.to_path_buf(),
        psyche.to_path_buf(),
        parent.to_path_buf(),
    ))
}

#[cfg(unix)]
fn open_directory_path_no_follow(path: &Path, context: &str) -> Result<File, String> {
    open_directory_path_no_follow_optional(path, context)?
        .ok_or_else(|| format!("{context} '{}' is missing", path.display()))
}

#[cfg(not(unix))]
fn prepare_workspace_parent_fallback(
    path: &Path,
    sync_created_directory: &mut impl FnMut(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("workspace path has no parent directory: {}", path.display()))?;
    let mut missing = Vec::new();
    let mut cursor = parent.to_path_buf();
    while !cursor.exists() {
        missing.push(cursor.clone());
        cursor = cursor
            .parent()
            .ok_or_else(|| {
                format!(
                    "workspace parent has no existing ancestor: {}",
                    parent.display()
                )
            })?
            .to_path_buf();
    }
    for directory in missing.into_iter().rev() {
        fs::create_dir(&directory).map_err(|error| {
            format!(
                "create workspace directory '{}': {}",
                directory.display(),
                error
            )
        })?;
        sync_created_directory(directory.parent().ok_or_else(|| {
            format!(
                "workspace directory '{}' has no parent",
                directory.display()
            )
        })?)?;
        sync_created_directory(&directory)?;
    }
    Ok(())
}

fn workspace_file_exists_in(
    workspace_dir: &SecureWorkspaceDir,
    path: &Path,
) -> Result<bool, String> {
    regular_file_exists(workspace_dir, path, "workspace")
}

fn finish_initial_workspace_forward(
    workspace_dir: &SecureWorkspaceDir,
    source_file: &File,
    expected_bytes: &[u8],
    path: &Path,
    parent: &Path,
    pending_path: &Path,
    committed_path: &Path,
    forward_path: &Path,
    sync_parent_directory: &mut impl FnMut(&SecureWorkspaceDir, &Path) -> Result<(), String>,
) -> Result<(), String> {
    let failure = match sync_parent_directory(workspace_dir, parent) {
        Ok(()) => {
            #[cfg(test)]
            run_post_initial_forward_sync_fault(path)?;
            "final initial workspace forward certification failed".to_string()
        }
        Err(error) => format!(
            "sync forward workspace marker '{}': {}",
            committed_path.display(),
            error
        ),
    };
    resolve_initial_workspace_after_marker_failure(
        workspace_dir,
        source_file,
        expected_bytes,
        path,
        parent,
        pending_path,
        committed_path,
        forward_path,
        failure,
        sync_parent_directory,
    )
}

fn commit_initial_workspace_forward(
    workspace_dir: &SecureWorkspaceDir,
    source_file: &File,
    expected_bytes: &[u8],
    path: &Path,
    parent: &Path,
    pending_path: &Path,
    committed_path: &Path,
    forward_path: &Path,
    sync_parent_directory: &mut impl FnMut(&SecureWorkspaceDir, &Path) -> Result<(), String>,
) -> Result<(), String> {
    verify_opened_regular_file(
        workspace_dir,
        source_file,
        forward_path,
        "workspace forward rollback",
    )?;
    verify_workspace_artifact_bytes(
        workspace_dir,
        forward_path,
        expected_bytes,
        "workspace forward rollback",
    )?;
    ensure_forward_workspace(workspace_dir, path, forward_path, true)?;
    verify_opened_workspace_artifact(
        workspace_dir,
        source_file,
        path,
        expected_bytes,
        "workspace temp",
    )?;
    declare_absent_forward_commit(workspace_dir, pending_path, committed_path)?;
    finish_initial_workspace_forward(
        workspace_dir,
        source_file,
        expected_bytes,
        path,
        parent,
        pending_path,
        committed_path,
        forward_path,
        sync_parent_directory,
    )
}

/// Finishes a save that created the workspace where none existed.
///
/// The twin of `finish_prior_workspace_transaction`, for the branch where
/// `had_workspace` was false. Both run after `mark_rollback_committed_with`
/// and both take its `commit_result` rather than deciding the commit
/// themselves; the difference is what a failure has to restore. With a prior
/// workspace there are bytes to put back, so that function takes them. Here
/// there was no file, so recovery is a choice between durably restoring the
/// absence and completing the forward commit — which is why this one needs
/// `rename_workspace_path` and does not need `recreate_pending_rollback`.
///
/// This was inlined in `save_workspace_to_inner` while its counterpart was a
/// named function, so the two halves of one decision could not be read side
/// by side.
fn finish_initial_workspace_transaction(
    workspace_dir: &SecureWorkspaceDir,
    source_file: &File,
    expected_bytes: &[u8],
    path: &Path,
    parent: &Path,
    pending_path: &Path,
    committed_path: &Path,
    forward_path: &Path,
    commit_result: Result<(), String>,
    sync_parent_directory: &mut impl FnMut(&SecureWorkspaceDir, &Path) -> Result<(), String>,
    restore_workspace_backup: &mut impl FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
    rename_workspace_path: &mut impl FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
) -> Result<(), String> {
    let commit_error = match commit_result {
        Ok(()) => {
            match declare_absent_forward_commit(workspace_dir, pending_path, committed_path) {
                Ok(()) => {
                    return finish_initial_workspace_forward(
                        workspace_dir,
                        source_file,
                        expected_bytes,
                        path,
                        parent,
                        pending_path,
                        committed_path,
                        forward_path,
                        sync_parent_directory,
                    )
                }
                Err(error) => {
                    if let Err(reset_error) =
                        declare_absent_rollback(workspace_dir, pending_path, committed_path)
                    {
                        let forward_error = commit_initial_workspace_forward(
                            workspace_dir,
                            source_file,
                            expected_bytes,
                            path,
                            parent,
                            pending_path,
                            committed_path,
                            forward_path,
                            sync_parent_directory,
                        );
                        return match forward_error {
                            Ok(()) => Ok(()),
                            Err(forward_error) => resolve_initial_workspace_after_marker_failure(
                                workspace_dir,
                                source_file,
                                expected_bytes,
                                path,
                                parent,
                                pending_path,
                                committed_path,
                                forward_path,
                                format!(
                                "{error}; {reset_error}; forward resolution failed: {forward_error}"
                            ),
                                sync_parent_directory,
                            ),
                        };
                    }
                    return match durably_restore_initial_absence(
                        workspace_dir,
                        path,
                        parent,
                        pending_path,
                        committed_path,
                        sync_parent_directory,
                        restore_workspace_backup,
                    ) {
                        Ok(()) => Err(error),
                        Err(rollback_error) => resolve_initial_workspace_after_marker_failure(
                            workspace_dir,
                            source_file,
                            expected_bytes,
                            path,
                            parent,
                            pending_path,
                            committed_path,
                            forward_path,
                            format!(
                                "{error}; restore reset absent rollback failed: {rollback_error}"
                            ),
                            sync_parent_directory,
                        ),
                    };
                }
            }
        }
        Err(error) => error,
    };

    match rollback_workspace_after_failed_save(
        workspace_dir,
        path,
        parent,
        pending_path,
        committed_path,
        sync_parent_directory,
        restore_workspace_backup,
        rename_workspace_path,
    ) {
        Ok(()) => Err(commit_error),
        Err(rollback_error) => {
            match durably_restore_initial_absence(
                workspace_dir,
                path,
                parent,
                pending_path,
                committed_path,
                sync_parent_directory,
                restore_workspace_backup,
            ) {
                Ok(()) => Err(format!("{commit_error}; {rollback_error}")),
                Err(retry_error) => match commit_initial_workspace_forward(
                    workspace_dir,
                    source_file,
                    expected_bytes,
                    path,
                    parent,
                    pending_path,
                    committed_path,
                    forward_path,
                    sync_parent_directory,
                ) {
                    Ok(()) => Ok(()),
                    Err(forward_error) => resolve_initial_workspace_after_marker_failure(
                        workspace_dir,
                        source_file,
                        expected_bytes,
                        path,
                        parent,
                        pending_path,
                        committed_path,
                        forward_path,
                        format!(
                            "{commit_error}; {rollback_error}; {retry_error}; forward resolution failed: {forward_error}"
                        ),
                        sync_parent_directory,
                    ),
                },
            }
        }
    }
}

fn finish_prior_workspace_transaction(
    workspace_dir: &SecureWorkspaceDir,
    source_file: &File,
    expected_bytes: &[u8],
    prior_bytes: &[u8],
    path: &Path,
    parent: &Path,
    pending_path: &Path,
    committed_path: &Path,
    forward_path: &Path,
    commit_result: Result<(), String>,
    sync_parent_directory: &mut impl FnMut(&SecureWorkspaceDir, &Path) -> Result<(), String>,
    restore_workspace_backup: &mut impl FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
    recreate_pending_rollback: &mut impl FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
) -> Result<(), String> {
    match commit_result {
        Ok(()) => match certify_prior_workspace_forward(
            workspace_dir,
            source_file,
            expected_bytes,
            path,
            parent,
            pending_path,
            committed_path,
            forward_path,
            false,
            sync_parent_directory,
        ) {
            Ok(()) => Ok(()),
            Err(error) => resolve_prior_workspace_after_commit_failure(
                workspace_dir,
                source_file,
                expected_bytes,
                prior_bytes,
                path,
                parent,
                pending_path,
                committed_path,
                forward_path,
                format!("final committed workspace certification failed: {error}"),
                sync_parent_directory,
                restore_workspace_backup,
                recreate_pending_rollback,
            ),
        },
        Err(error) => resolve_prior_workspace_after_commit_failure(
            workspace_dir,
            source_file,
            expected_bytes,
            prior_bytes,
            path,
            parent,
            pending_path,
            committed_path,
            forward_path,
            error,
            sync_parent_directory,
            restore_workspace_backup,
            recreate_pending_rollback,
        ),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AbsentRollbackResolution {
    Rollback,
    Forward { require_candidate: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AbsentRollbackInterpretation {
    Missing,
    Resolved(AbsentRollbackResolution),
    Ambiguous,
}

fn ensure_forward_workspace(
    workspace_dir: &SecureWorkspaceDir,
    path: &Path,
    forward_path: &Path,
    require_candidate: bool,
) -> Result<(), String> {
    let Some(forward_file) = open_existing_regular_file(
        workspace_dir,
        forward_path,
        "workspace forward rollback",
        false,
    )?
    else {
        if require_candidate {
            return Err(format!(
                "workspace forward rollback '{}' is missing",
                forward_path.display()
            ));
        }
        if regular_file_exists(workspace_dir, path, "workspace")? {
            return Ok(());
        }
        return Err(format!(
            "forward workspace '{}' and rollback '{}' are both missing",
            path.display(),
            forward_path.display()
        ));
    };

    if !regular_file_exists(workspace_dir, path, "workspace")? {
        hard_link_workspace_path(workspace_dir, forward_path, path).map_err(|error| {
            format!(
                "restore forward workspace '{}' from '{}': {}",
                path.display(),
                forward_path.display(),
                error
            )
        })?;
    }
    verify_opened_regular_file(
        workspace_dir,
        &forward_file,
        path,
        "workspace forward rollback",
    )
}

fn rollback_workspace_after_failed_save(
    workspace_dir: &SecureWorkspaceDir,
    path: &Path,
    parent: &Path,
    pending_path: &Path,
    committed_path: &Path,
    sync_parent_directory: &mut impl FnMut(&SecureWorkspaceDir, &Path) -> Result<(), String>,
    restore_workspace_backup: &mut impl FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
    rename_workspace_path: &mut impl FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
) -> Result<(), String> {
    if regular_file_exists(workspace_dir, pending_path, "workspace pending rollback")? {
        recover_pending_workspace(
            workspace_dir,
            path,
            parent,
            pending_path,
            committed_path,
            sync_parent_directory,
            restore_workspace_backup,
            rename_workspace_path,
        )
        .map_err(|error| format!("rollback restoration failed: {error}"))?;
        Ok(())
    } else if regular_file_exists(
        workspace_dir,
        committed_path,
        "workspace committed rollback",
    )? {
        restore_prior_workspace_state(
            workspace_dir,
            committed_path,
            path,
            restore_workspace_backup,
        )
        .map_err(|error| {
            format!(
                "restore failed workspace '{}' from committed rollback '{}': {}",
                path.display(),
                committed_path.display(),
                error
            )
        })?;
        sync_parent_directory(workspace_dir, parent).map_err(|error| {
            format!(
                "sync restoration of failed workspace '{}' from committed rollback '{}': {}",
                path.display(),
                committed_path.display(),
                error
            )
        })
    } else if regular_file_exists(workspace_dir, path, "workspace")? {
        unlink_workspace_path(workspace_dir, path, "workspace")
            .map_err(|e| format!("remove failed workspace '{}': {}", path.display(), e))?;
        sync_parent_directory(workspace_dir, parent).map_err(|error| {
            format!(
                "sync removal of failed workspace '{}': {}",
                path.display(),
                error
            )
        })
    } else {
        Ok(())
    }
}

fn restore_prior_workspace_state(
    workspace_dir: &SecureWorkspaceDir,
    recovery_path: &Path,
    path: &Path,
    restore_workspace_backup: &mut impl FnMut(&SecureWorkspaceDir, &Path, &Path) -> Result<(), String>,
) -> Result<(), String> {
    if absent_rollback_marker_path(recovery_path) {
        if regular_file_exists(workspace_dir, path, "workspace")? {
            unlink_workspace_path(workspace_dir, path, "workspace").map_err(|error| {
                format!("remove failed workspace '{}': {}", path.display(), error)
            })?;
        }
        Ok(())
    } else {
        restore_workspace_backup(workspace_dir, recovery_path, path)
    }
}

struct WorkspaceFileLock {
    file: File,
}

impl WorkspaceFileLock {
    fn shared(workspace_dir: &SecureWorkspaceDir, path: &Path) -> Result<Self, String> {
        Self::acquire(workspace_dir, path, LockMode::Shared)
    }

    fn exclusive(workspace_dir: &SecureWorkspaceDir, path: &Path) -> Result<Self, String> {
        Self::acquire(workspace_dir, path, LockMode::Exclusive)
    }

    fn acquire(
        workspace_dir: &SecureWorkspaceDir,
        path: &Path,
        mode: LockMode,
    ) -> Result<Self, String> {
        let parent = path
            .parent()
            .ok_or_else(|| format!("workspace path has no parent directory: {}", path.display()))?;
        let file_name = path
            .file_name()
            .ok_or_else(|| format!("workspace path has no file name: {}", path.display()))?
            .to_string_lossy();
        let lock_path = workspace_lock_path(parent, &file_name);
        let file = open_workspace_lock(workspace_dir, &lock_path)?;
        #[cfg(unix)]
        {
            let operation = match mode {
                LockMode::Shared => libc::LOCK_SH,
                LockMode::Exclusive => libc::LOCK_EX,
            };
            loop {
                if unsafe { libc::flock(file.as_raw_fd(), operation) } == 0 {
                    break;
                }
                let error = std::io::Error::last_os_error();
                if error.kind() != std::io::ErrorKind::Interrupted {
                    return Err(format!(
                        "lock workspace lock '{}': {}",
                        lock_path.display(),
                        error
                    ));
                }
            }
        }
        verify_opened_regular_file(workspace_dir, &file, &lock_path, "workspace lock")?;
        Ok(Self { file })
    }
}

impl Drop for WorkspaceFileLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        unsafe {
            libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

enum LockMode {
    Shared,
    Exclusive,
}

fn sync_workspace_directory(
    workspace_dir: &SecureWorkspaceDir,
    _parent: &Path,
) -> Result<(), String> {
    workspace_dir.sync()
}

struct TempFileGuard<'a> {
    workspace_dir: &'a SecureWorkspaceDir,
    path: PathBuf,
    committed: bool,
}

impl<'a> TempFileGuard<'a> {
    fn new(workspace_dir: &'a SecureWorkspaceDir, path: PathBuf) -> Self {
        Self {
            workspace_dir,
            path,
            committed: false,
        }
    }

    fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for TempFileGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = unlink_workspace_path(self.workspace_dir, &self.path, "workspace temp");
        }
    }
}

#[cfg(test)]
thread_local! {
    static POST_VERIFICATION_PRE_RENAME_REPLACEMENT: RefCell<Option<Vec<u8>>> =
        const { RefCell::new(None) };
    static POST_RESTORE_VERIFICATION_PRE_RENAME_REPLACEMENT: RefCell<Option<Vec<u8>>> =
        const { RefCell::new(None) };
    static TRUSTED_RESTORE_CANDIDATE_FAILURE: RefCell<Option<RestoreCandidateFileOperation>> =
        const { RefCell::new(None) };
    static POST_INITIAL_FORWARD_SYNC_FAULT: RefCell<Option<PostInitialForwardSyncFault>> =
        const { RefCell::new(None) };
    static MARKER_FILE_FAULT: RefCell<Option<MarkerFileFaultPlan>> = const { RefCell::new(None) };
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RestoreCandidateFileOperation {
    Write,
    Sync,
}

#[cfg(test)]
enum PostInitialForwardSyncFault {
    ReplaceWorkspace(Vec<u8>),
}

#[cfg(test)]
fn run_post_initial_forward_sync_fault(path: &Path) -> Result<(), String> {
    POST_INITIAL_FORWARD_SYNC_FAULT.with(|fault| {
        let Some(fault) = fault.borrow_mut().take() else {
            return Ok(());
        };
        match fault {
            PostInitialForwardSyncFault::ReplaceWorkspace(replacement) => {
                fs::remove_file(path).map_err(|error| error.to_string())?;
                fs::write(path, replacement).map_err(|error| error.to_string())
            }
        }
    })
}

#[cfg(test)]
#[derive(Clone, Copy)]
enum MarkerFileFaultMode {
    RepeatedWriteWithPersistedEmptyMarker,
    RepeatedSyncWithPersistedForwardMarker,
    PartialWriteWithPersistedTornMarker,
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum MarkerFileOperation {
    Write,
    Sync,
}

#[cfg(test)]
struct MarkerFileFaultPlan {
    mode: MarkerFileFaultMode,
    armed: bool,
    failures: usize,
}

#[cfg(test)]
fn run_marker_file_fault(
    operation: MarkerFileOperation,
    marker: &mut File,
    marker_path: &Path,
    payload: &[u8],
) -> Result<(), String> {
    MARKER_FILE_FAULT.with(|fault| {
        let mut fault = fault.borrow_mut();
        let Some(plan) = fault.as_mut() else {
            return Ok(());
        };
        match plan.mode {
            MarkerFileFaultMode::RepeatedWriteWithPersistedEmptyMarker => {
                if operation != MarkerFileOperation::Write
                    || (!plan.armed && payload != ABSENT_FORWARD_MARKER)
                {
                    return Ok(());
                }
                plan.armed = true;
                plan.failures += 1;
                if plan.failures == 1 {
                    marker.sync_all().map_err(|error| {
                        format!(
                            "persist empty absent workspace marker '{}': {}",
                            marker_path.display(),
                            error
                        )
                    })?;
                }
                Err(format!(
                    "injected repeated marker write failure #{}",
                    plan.failures
                ))
            }
            MarkerFileFaultMode::RepeatedSyncWithPersistedForwardMarker => {
                if operation != MarkerFileOperation::Sync
                    || (!plan.armed && payload != ABSENT_FORWARD_MARKER)
                {
                    return Ok(());
                }
                plan.armed = true;
                plan.failures += 1;
                marker.set_len(0).map_err(|error| {
                    format!(
                        "reset persisted forward marker '{}': {}",
                        marker_path.display(),
                        error
                    )
                })?;
                marker.rewind().map_err(|error| {
                    format!(
                        "rewind persisted forward marker '{}': {}",
                        marker_path.display(),
                        error
                    )
                })?;
                marker.write_all(ABSENT_FORWARD_MARKER).map_err(|error| {
                    format!(
                        "persist forward marker '{}': {}",
                        marker_path.display(),
                        error
                    )
                })?;
                marker.flush().map_err(|error| {
                    format!(
                        "flush persisted forward marker '{}': {}",
                        marker_path.display(),
                        error
                    )
                })?;
                marker.sync_all().map_err(|error| {
                    format!(
                        "sync persisted forward marker '{}': {}",
                        marker_path.display(),
                        error
                    )
                })?;
                Err(format!(
                    "injected repeated marker file sync failure #{}",
                    plan.failures
                ))
            }
            MarkerFileFaultMode::PartialWriteWithPersistedTornMarker => {
                if operation != MarkerFileOperation::Write
                    || (!plan.armed && payload != ABSENT_FORWARD_MARKER)
                {
                    return Ok(());
                }
                plan.armed = true;
                plan.failures += 1;
                let partial_len = payload.len() / 2;
                marker.write_all(&payload[..partial_len]).map_err(|error| {
                    format!(
                        "persist partial absent workspace marker '{}': {}",
                        marker_path.display(),
                        error
                    )
                })?;
                marker.flush().map_err(|error| {
                    format!(
                        "flush partial absent workspace marker '{}': {}",
                        marker_path.display(),
                        error
                    )
                })?;
                marker.sync_all().map_err(|error| {
                    format!(
                        "sync partial absent workspace marker '{}': {}",
                        marker_path.display(),
                        error
                    )
                })?;
                Err(format!(
                    "injected partial marker write failure #{}",
                    plan.failures
                ))
            }
        }
    })
}

#[cfg(unix)]
fn ensure_workspace_storage_supported() -> Result<(), String> {
    Ok(())
}

#[cfg(not(unix))]
fn ensure_workspace_storage_supported() -> Result<(), String> {
    Err(
        "native workspace persistence is unavailable on this platform because secure atomic writes are not implemented"
            .to_string(),
    )
}

#[tauri::command]
pub(crate) fn workspace_load(webview: tauri::Webview) -> Result<Option<Value>, String> {
    ensure_trusted_workspace_caller(webview.label())?;
    ensure_workspace_storage_supported()?;
    load_workspace_from(&workspace_default_path()?)
}

#[tauri::command]
pub(crate) fn workspace_save(webview: tauri::Webview, workspace: Value) -> Result<(), String> {
    ensure_trusted_workspace_caller(webview.label())?;
    ensure_workspace_storage_supported()?;
    save_workspace_to(&workspace_default_path()?, &workspace)
}

fn ensure_trusted_workspace_caller(label: &str) -> Result<(), String> {
    if label == "main" {
        return Ok(());
    }
    Err(format!(
        "workspace storage is only available to trusted webview 'main'; rejected caller '{label}'"
    ))
}

#[cfg(all(test, unix))]
mod tests;
