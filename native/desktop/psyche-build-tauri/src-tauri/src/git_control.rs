//! Reading Git state without trusting the repository that supplies it.
//!
//! #197 slice 4. Every Git command the desktop exposes — status, diff, log,
//! worktrees — runs a subprocess against a directory the user chose, so the
//! repository is untrusted input. Most of this module is the checking that
//! makes running `git` there safe rather than the running itself.
//!
//! Three things it defends against, none of which is obvious from a command
//! name. A repository can configure filter, diff and merge drivers that
//! execute arbitrary programs, so config is read through an isolated
//! environment rather than inherited. A `.git` directory can be swapped for a
//! symlink or a reparse point between one command and the next, so directory
//! identity is verified by handle rather than by path. And a worktree can
//! point its `gitdir` anywhere, so a linked worktree is accepted only after
//! its root is confirmed.
//!
//! `git_dir_for_worktree` classifies the `.git` marker with
//! `symlink_metadata` (which does not follow symlinks or reparse points,
//! unlike `Path::is_dir`/`Path::is_file`) and reads a linked worktree's
//! `.git` file through `GitMetadataDirectory`, the same TOCTOU-safe,
//! size-bounded primitive used elsewhere in this module. It is reachable
//! from the `git_log` command with a caller-chosen root, and the directory
//! it returns is used to build the `index` and `objects` paths that are read
//! afterwards, so both checks matter.
//!
//! That is why the Windows file-identity helpers live here: they exist to
//! answer "is this the same directory I checked a moment ago", which is a Git
//! safety question rather than a filesystem utility.
//!
//! For the restore path, follow `commands::git_worktrees` to
//! `git_worktree_list` for placement or `git_worktrees` for full status.
//! Both run off the UI thread. PTY and session callers also depend on
//! `linked_worktree_roots` and `verified_worktree_root` for worktree identity.

use super::*;

pub(crate) fn linked_worktree_roots(project_root: &Path) -> Result<Vec<PathBuf>, String> {
    let root = project_root
        .to_str()
        .ok_or_else(|| "project root is not valid UTF-8".to_string())?;
    let raw = run_git_metadata(root, &["worktree", "list", "--porcelain"])?;
    Ok(parse_git_worktrees(&raw)
        .into_iter()
        .filter(|worktree| !worktree.bare && !worktree.prunable && !worktree.missing)
        .filter_map(|worktree| {
            let canonical = Path::new(&worktree.path).canonicalize().ok()?;
            acceptance::require_local_project(&canonical).ok()?;
            canonical.is_dir().then_some(canonical)
        })
        .collect())
}

pub(crate) fn verified_worktree_root(project_root: &str, cwd: &Path) -> Result<PathBuf, String> {
    let canonical_root = canonical_project_root(project_root)?;
    let canonical_cwd = cwd
        .canonicalize()
        .map_err(|e| format!("PTY cwd '{}': {}", cwd.display(), e))?;
    acceptance::require_local_project(&canonical_cwd)?;
    if canonical_cwd.starts_with(&canonical_root) {
        return Ok(canonical_root);
    }
    linked_worktree_roots(&canonical_root)?
        .into_iter()
        .filter(|root| canonical_cwd.starts_with(root))
        .max_by_key(|root| root.components().count())
        .ok_or_else(|| {
            format!(
                "PTY cwd is outside the project and its linked worktrees: {}",
                cwd.display()
            )
        })
}

#[cfg(test)]
fn git_repository_config_available(root: &str) -> Result<bool, String> {
    let out = git_command(root)
        .args(["rev-parse", "--git-dir"])
        .output()
        .map_err(|e| format!("git: {}", e))?;
    Ok(out.status.success())
}

#[cfg(any(windows, test))]
fn has_windows_verbatim_disk_prefix(encoded: &[u16]) -> bool {
    const VERBATIM_PREFIX: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];

    encoded.starts_with(&VERBATIM_PREFIX)
        && encoded.get(4).is_some_and(|unit| {
            (b'A' as u16..=b'Z' as u16).contains(unit) || (b'a' as u16..=b'z' as u16).contains(unit)
        })
        && encoded.get(5) == Some(&(b':' as u16))
        && encoded.get(6) == Some(&(b'\\' as u16))
}

pub(crate) fn git_subprocess_root(root: &Path) -> Cow<'_, Path> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};

        let encoded = root.as_os_str().encode_wide().collect::<Vec<_>>();
        if has_windows_verbatim_disk_prefix(&encoded) {
            return Cow::Owned(PathBuf::from(OsString::from_wide(&encoded[4..])));
        }
    }

    Cow::Borrowed(root)
}

fn git_command(root: &str) -> std::process::Command {
    #[cfg(test)]
    TEST_GIT_COMMAND_COUNT.with(|count| *count.borrow_mut() += 1);
    let mut command = std::process::Command::new("git");
    command.current_dir(git_subprocess_root(Path::new(root)).as_ref());
    #[cfg(test)]
    TEST_GIT_ENV_OVERRIDES.with(|overrides| {
        for (key, value) in overrides.borrow().iter() {
            match value {
                Some(value) => {
                    command.env(key, value);
                }
                None => {
                    command.env_remove(key);
                }
            }
        }
    });
    // Inspection must retain repository/global paths without inheriting
    // command-scope configuration supplied by the parent process.
    command.env_remove("GIT_CONFIG_PARAMETERS");
    command.env_remove("GIT_CONFIG_COUNT");
    command
}

fn git_worktree_config_enabled(root: &str) -> Result<bool, String> {
    let out = git_command(root)
        .args([
            "config",
            "--local",
            "--includes",
            "--bool",
            "--default=false",
            "extensions.worktreeConfig",
        ])
        .output()
        .map_err(|e| format!("git: {}", e))?;
    if !out.status.success() {
        let stderr = String::from_utf8(out.stderr)
            .map_err(|err| format!("git config returned invalid UTF-8 stderr: {err}"))?
            .trim()
            .to_string();
        return Err(if stderr.is_empty() {
            format!(
                "git config extensions.worktreeConfig query failed with status {}",
                out.status
            )
        } else {
            format!(
                "git config extensions.worktreeConfig query failed: {}",
                stderr
            )
        });
    }
    match String::from_utf8(out.stdout)
        .map_err(|err| format!("git config returned invalid UTF-8 stdout: {err}"))?
        .trim()
    {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(
            "git config extensions.worktreeConfig query returned a non-boolean value".to_string(),
        ),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GitFilterDriverKind {
    Clean,
    Process,
    Required,
}

#[derive(Default)]
struct GitFilterScopeConfig {
    values: HashMap<String, String>,
}

impl GitFilterScopeConfig {
    fn value(&self, key: &str) -> Option<String> {
        self.values.get(key).cloned()
    }

    fn bool(&self, key: &str) -> Result<Option<bool>, String> {
        let Some(value) = self.values.get(key) else {
            return Ok(None);
        };
        match value.trim().to_ascii_lowercase().as_str() {
            "" | "true" | "yes" | "on" | "1" => Ok(Some(true)),
            "false" | "no" | "off" | "0" => Ok(Some(false)),
            _ => Err(format!(
                "git config {key} query returned a non-boolean value"
            )),
        }
    }

    fn driver_names(&self) -> Result<Vec<(String, GitFilterDriverKind)>, String> {
        let mut drivers = Vec::new();
        for key in self.values.keys() {
            let Some(rest) = key.strip_prefix("filter.") else {
                continue;
            };
            let (driver, kind) = if let Some(driver) = rest.strip_suffix(".clean") {
                (driver, GitFilterDriverKind::Clean)
            } else if let Some(driver) = rest.strip_suffix(".process") {
                (driver, GitFilterDriverKind::Process)
            } else if let Some(driver) = rest.strip_suffix(".required") {
                (driver, GitFilterDriverKind::Required)
            } else {
                continue;
            };
            if driver.is_empty() {
                return Err("git config returned an empty filter driver name".to_string());
            }
            drivers.push((driver.to_string(), kind));
        }
        Ok(drivers)
    }
}

fn git_filter_config_for_scope(root: &str, scope: &str) -> Result<GitFilterScopeConfig, String> {
    #[cfg(test)]
    TEST_GIT_FILTER_SCOPE_QUERIES.with(|queries| queries.borrow_mut().push(scope.to_string()));
    let out = git_command(root)
        .args([
            "config",
            scope,
            "--includes",
            "--null",
            "--get-regexp",
            r"^filter\..*\.(clean|process|required)$",
        ])
        .output()
        .map_err(|e| format!("git: {}", e))?;
    if !out.status.success() {
        if out.status.code() == Some(1) {
            return Ok(GitFilterScopeConfig::default());
        }
        let stderr = String::from_utf8(out.stderr)
            .map_err(|err| format!("git config returned invalid UTF-8 stderr: {err}"))?
            .trim()
            .to_string();
        return Err(if stderr.is_empty() {
            format!("git config filter query failed with status {}", out.status)
        } else {
            format!("git config filter query failed: {}", stderr)
        });
    }

    let mut config = GitFilterScopeConfig::default();
    for record in out
        .stdout
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
    {
        let Some(separator) = record.iter().position(|byte| *byte == b'\n') else {
            return Err("git config filter query returned malformed output".to_string());
        };
        let (key_bytes, value_bytes) = record.split_at(separator);
        let key = std::str::from_utf8(key_bytes)
            .map_err(|_| "git config filter query returned invalid UTF-8 keys".to_string())?;
        let value = std::str::from_utf8(&value_bytes[1..]).map_err(|err| {
            format!("git config {key} query returned invalid UTF-8 stdout: {err}")
        })?;
        config.values.insert(key.to_string(), value.to_string());
    }
    Ok(config)
}

#[derive(Debug, PartialEq, Eq)]
struct GitFilterDriverOverride {
    driver: String,
    clean: Option<String>,
    process: Option<String>,
    required: Option<bool>,
    repository_clean: bool,
    repository_process: bool,
}

fn git_filter_driver_override_from_scopes(
    driver: String,
    repository_clean: bool,
    repository_process: bool,
    system: &GitFilterScopeConfig,
    global: &GitFilterScopeConfig,
) -> Result<GitFilterDriverOverride, String> {
    let clean_key = format!("filter.{driver}.clean");
    let process_key = format!("filter.{driver}.process");
    let required_key = format!("filter.{driver}.required");
    Ok(GitFilterDriverOverride {
        clean: global
            .value(&clean_key)
            .or_else(|| system.value(&clean_key)),
        process: global
            .value(&process_key)
            .or_else(|| system.value(&process_key)),
        required: match global.bool(&required_key)? {
            Some(value) => Some(value),
            None => system.bool(&required_key)?,
        },
        repository_clean,
        repository_process,
        driver,
    })
}

#[cfg(test)]
fn git_filter_driver_override(
    root: &str,
    driver: String,
    repository_clean: bool,
    repository_process: bool,
) -> Result<GitFilterDriverOverride, String> {
    let system = git_filter_config_for_scope(root, "--system")?;
    let global = git_filter_config_for_scope(root, "--global")?;
    git_filter_driver_override_from_scopes(
        driver,
        repository_clean,
        repository_process,
        &system,
        &global,
    )
}

#[cfg(test)]
fn git_filter_driver_overrides(root: &str) -> Result<Vec<GitFilterDriverOverride>, String> {
    if !git_repository_config_available(root)? {
        return Ok(Vec::new());
    }

    let local = git_filter_config_for_scope(root, "--local")?;
    let mut drivers = local.driver_names()?;
    // Without extensions.worktreeConfig, `git config --worktree` falls back to
    // local config instead of reporting an unavailable worktree scope. Only
    // query worktree-owned config when the repository explicitly enables it.
    if git_worktree_config_enabled(root)? {
        drivers.extend(git_filter_config_for_scope(root, "--worktree")?.driver_names()?);
    }
    let system = git_filter_config_for_scope(root, "--system")?;
    let global = git_filter_config_for_scope(root, "--global")?;
    drivers.sort_by(|left, right| left.0.cmp(&right.0));
    let mut driver_sources: Vec<(String, bool, bool)> = Vec::new();
    for (driver, kind) in drivers {
        if driver_sources.last().map(|entry| entry.0.as_str()) != Some(driver.as_str()) {
            driver_sources.push((driver, false, false));
        }
        let entry = driver_sources.last_mut().expect("driver entry must exist");
        match kind {
            GitFilterDriverKind::Clean => entry.1 = true,
            GitFilterDriverKind::Process => entry.2 = true,
            GitFilterDriverKind::Required => {}
        }
    }
    driver_sources
        .into_iter()
        .map(|(driver, repository_clean, repository_process)| {
            git_filter_driver_override_from_scopes(
                driver,
                repository_clean,
                repository_process,
                &system,
                &global,
            )
        })
        .collect()
}

fn git_trusted_filter_driver_overrides(root: &str) -> Result<Vec<GitFilterDriverOverride>, String> {
    let system = git_filter_config_for_scope(root, "--system")?;
    let global = git_filter_config_for_scope(root, "--global")?;
    let mut drivers = system.driver_names()?;
    drivers.extend(global.driver_names()?);
    drivers.sort_by(|left, right| left.0.cmp(&right.0));
    drivers.dedup_by(|left, right| left.0 == right.0);
    drivers
        .into_iter()
        .map(|(driver, _)| {
            git_filter_driver_override_from_scopes(driver, false, false, &system, &global)
        })
        .collect()
}

fn git_url_rewrite_config_for_scope(
    root: &str,
    scope: &str,
) -> Result<Vec<(String, String)>, String> {
    let out = git_command(root)
        .args([
            "config",
            scope,
            "--includes",
            "--null",
            "--get-regexp",
            r"^url\..*\.insteadof$",
        ])
        .output()
        .map_err(|e| format!("git: {}", e))?;
    if !out.status.success() {
        if out.status.code() == Some(1) {
            return Ok(Vec::new());
        }
        let stderr = String::from_utf8(out.stderr)
            .map_err(|err| format!("git config returned invalid UTF-8 stderr: {err}"))?
            .trim()
            .to_string();
        return Err(if stderr.is_empty() {
            format!(
                "git config URL rewrite query failed with status {}",
                out.status
            )
        } else {
            format!("git config URL rewrite query failed: {}", stderr)
        });
    }

    let mut values = Vec::new();
    for record in out
        .stdout
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
    {
        let Some(separator) = record.iter().position(|byte| *byte == b'\n') else {
            return Err("git config URL rewrite query returned malformed output".to_string());
        };
        let (key_bytes, value_bytes) = record.split_at(separator);
        let key = std::str::from_utf8(key_bytes)
            .map_err(|_| "git config URL rewrite query returned invalid UTF-8 keys".to_string())?;
        let value = std::str::from_utf8(&value_bytes[1..]).map_err(|err| {
            format!("git config {key} query returned invalid UTF-8 stdout: {err}")
        })?;
        values.push((key.to_string(), value.to_string()));
    }
    Ok(values)
}

fn git_trusted_url_rewrite_config(root: &str) -> Result<Vec<(String, String)>, String> {
    let mut values = git_url_rewrite_config_for_scope(root, "--system")?;
    values.extend(git_url_rewrite_config_for_scope(root, "--global")?);
    Ok(values)
}

fn git_metadata_output(root: &str, args: &[&str]) -> Result<std::process::Output, String> {
    git_command(root)
        .args(args)
        .output()
        .map_err(|e| format!("git: {}", e))
}

fn run_git_metadata(root: &str, args: &[&str]) -> Result<String, String> {
    let out = git_metadata_output(root, args)?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("git {:?} failed", args)
        } else {
            err
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn normalize_git_metadata_path(path: &Path) -> PathBuf {
    use std::path::Component;

    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                let can_pop = matches!(
                    normalized.components().next_back(),
                    Some(Component::Normal(_))
                );
                if can_pop {
                    normalized.pop();
                } else if !path.is_absolute() {
                    normalized.push(component.as_os_str());
                }
            }
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                normalized.push(component.as_os_str());
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        normalized
    }
}

fn resolve_git_path(root: &Path, raw: &str) -> PathBuf {
    let path = PathBuf::from(raw.trim());
    if path.is_absolute() {
        normalize_git_metadata_path(&path)
    } else {
        normalize_git_metadata_path(&root.join(path))
    }
}

const MAX_LINKED_WORKTREE_GITDIR_FILE_BYTES: u64 = 64 * 1024;

enum GitMarkerKind {
    Directory,
    File,
    Missing,
}

/// Classifies a candidate `.git` marker without following symlinks or
/// reparse points: `symlink_metadata` never follows the final path
/// component, unlike `Path::is_dir`/`Path::is_file`, which call
/// `metadata()` and do.
fn git_marker_kind(dot_git: &Path, label: &str) -> Result<GitMarkerKind, String> {
    match std::fs::symlink_metadata(dot_git) {
        Ok(metadata) => {
            if metadata_is_link_like(&metadata) {
                return Err(format!(
                    "{label} is a symlink, which is not a supported marker"
                ));
            }
            if metadata.is_dir() {
                Ok(GitMarkerKind::Directory)
            } else if metadata.is_file() {
                Ok(GitMarkerKind::File)
            } else {
                Err(format!("{label} is not a regular file or directory"))
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(GitMarkerKind::Missing),
        Err(error) => Err(format!("inspect {label}: {error}")),
    }
}

fn git_dir_for_worktree(root: &Path) -> Result<(PathBuf, PathBuf), String> {
    let mut current = Some(root);
    while let Some(candidate) = current {
        let dot_git = candidate.join(".git");
        let label = "worktree .git marker";
        match git_marker_kind(&dot_git, label)? {
            GitMarkerKind::Directory => {
                // Unlike the `File` branch below, this only returns a path;
                // it does not open or pin the `.git` directory itself. That
                // is safe: every production caller resolves this path and
                // then immediately opens it with a no-follow
                // (`O_NOFOLLOW`/reparse-point-rejecting) handle before
                // reading anything from inside it (see
                // `GitInspectionRepository::snapshot`'s `git_dir_handle`).
                // A `.git` marker swapped for a symlink between this
                // classification and that open fails closed there rather
                // than being followed, so no separate pin is needed here.
                return Ok((candidate.to_path_buf(), dot_git));
            }
            GitMarkerKind::File => {
                // Reuse the hardened, TOCTOU-safe, size-bounded reader:
                // opening the parent directory and the child file with
                // O_NOFOLLOW (or the platform equivalent) rejects a
                // marker that is, or becomes, a symlink between the
                // classification above and this read.
                let label = "linked worktree Git directory marker";
                let directory = GitMetadataDirectory::open(candidate, "worktree directory")?;
                let bytes = directory
                    .read_file(".git", label, MAX_LINKED_WORKTREE_GITDIR_FILE_BYTES)
                    .map_err(|error| error.into_message(label))?;
                directory.validate("worktree directory")?;
                let text =
                    String::from_utf8(bytes).map_err(|_| format!("{label} is not valid UTF-8"))?;
                let raw = text
                    .trim()
                    .strip_prefix("gitdir:")
                    .ok_or_else(|| "linked worktree .git file is malformed".to_string())?
                    .trim();
                let git_dir = resolve_git_path(candidate, raw);
                return Ok((candidate.to_path_buf(), git_dir));
            }
            GitMarkerKind::Missing => {}
        }
        current = candidate.parent();
    }
    Err("not a Git worktree".to_string())
}

fn git_repository_paths(root: &Path) -> Result<(Option<PathBuf>, PathBuf), String> {
    let worktree_paths =
        || git_dir_for_worktree(root).map(|(work_tree, git_dir)| (Some(work_tree), git_dir));
    match git_marker_kind(&root.join(".git"), "worktree .git marker")? {
        GitMarkerKind::Directory | GitMarkerKind::File => return worktree_paths(),
        GitMarkerKind::Missing => {}
    }

    match std::fs::symlink_metadata(root) {
        Ok(metadata) if metadata.is_dir() && !metadata_is_link_like(&metadata) => {}
        Ok(_) => return worktree_paths(),
        Err(error) => {
            if error.kind() == std::io::ErrorKind::NotFound {
                return worktree_paths();
            }
            return Err(format!("inspect Git directory: {error}"));
        }
    }

    let git_dir = GitMetadataDirectory::open(root, "Git directory")?;
    if git_directory_looks_bare(&git_dir)? {
        return Ok((None, root.to_path_buf()));
    }
    worktree_paths()
}

#[cfg(test)]
fn git_common_dir(git_dir: &Path) -> Result<PathBuf, String> {
    let commondir = git_dir.join("commondir");
    if !commondir.is_file() {
        return Ok(git_dir.to_path_buf());
    }
    let raw = std::fs::read_to_string(&commondir)
        .map_err(|e| format!("read Git common directory: {e}"))?;
    Ok(resolve_git_path(git_dir, &raw))
}

const MAX_GIT_COMMONDIR_FILE_BYTES: u64 = 4 * 1024;

/// Bounds a plain, unpacked `HEAD` file (`ref: refs/heads/<name>\n` or a
/// bare object id): real Git HEAD contents are at most a few hundred
/// bytes, so this is generous headroom, not a soft limit meant to be hit.
const MAX_GIT_HEAD_BYTES: u64 = 4 * 1024;
const MAX_GIT_INDEX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_GIT_LOOSE_REF_BYTES: u64 = 4 * 1024;
const MAX_GIT_PACKED_REFS_BYTES: u64 = 64 * 1024 * 1024;

fn git_directory_has_metadata_file(
    git_dir: &GitMetadataDirectory,
    name: &str,
    label: &str,
    max_bytes: u64,
) -> Result<bool, String> {
    match git_dir.read_file(name, label, max_bytes) {
        Ok(_) => Ok(true),
        Err(GitMetadataReadError::NotFound) => Ok(false),
        Err(error) => Err(error.into_message(label)),
    }
}

fn git_directory_has_metadata_directory(
    git_dir: &GitMetadataDirectory,
    name: &str,
    label: &str,
) -> Result<bool, String> {
    match git_dir.open_directory(name, label) {
        Ok(directory) => {
            directory.validate(label)?;
            Ok(true)
        }
        Err(GitMetadataReadError::NotFound) => Ok(false),
        Err(error) => Err(error.into_message(label)),
    }
}

fn git_directory_looks_bare(git_dir: &GitMetadataDirectory) -> Result<bool, String> {
    let has_head =
        git_directory_has_metadata_file(git_dir, "HEAD", "Git HEAD", MAX_GIT_HEAD_BYTES)?;
    if !has_head {
        git_dir.validate("Git directory")?;
        return Ok(false);
    }
    let has_objects =
        git_directory_has_metadata_directory(git_dir, "objects", "Git objects directory")?;
    let has_commondir = git_directory_has_metadata_file(
        git_dir,
        "commondir",
        "Git commondir file",
        MAX_GIT_COMMONDIR_FILE_BYTES,
    )?;
    git_dir.validate("Git directory")?;
    Ok(has_objects || has_commondir)
}

/// Same resolution as [`git_common_dir`], but classifies the `commondir`
/// marker via the pinned directory handle's own no-follow, fd-relative
/// open, rather than a second, separate path-based stat. Existence,
/// symlink-ness, and directory-ness are all classified by the same
/// `openat`/`NtCreateFile` call that performs the read, so nothing about
/// the marker's type can be decided from a lookup that could itself have
/// raced against a swap of the resolved Git directory or the marker
/// inside it. This closes the same TOCTOU window `git_dir_for_worktree`
/// already defends against for the `.git` marker itself: a hostile
/// repository swapping its Git directory, or the `commondir` file inside
/// it, for a symlink between resolution and this read must not redirect
/// where the common directory is believed to live.
fn git_common_dir_pinned(handle: &GitMetadataDirectory, git_dir: &Path) -> Result<PathBuf, String> {
    let label = "Git commondir file";
    match handle.read_file("commondir", label, MAX_GIT_COMMONDIR_FILE_BYTES) {
        Ok(bytes) => {
            let raw =
                String::from_utf8(bytes).map_err(|_| format!("{label} is not valid UTF-8"))?;
            Ok(resolve_git_path(git_dir, &raw))
        }
        Err(GitMetadataReadError::NotFound) => Ok(git_dir.to_path_buf()),
        Err(error) => Err(error.into_message(label)),
    }
}

fn is_valid_git_ref_name(name: &str) -> bool {
    if name == "@"
        || !name.contains('/')
        || name.starts_with('/')
        || name.ends_with('/')
        || name.ends_with('.')
        || name.contains("..")
        || name.contains("@{")
        || name.contains("//")
    {
        return false;
    }
    if name.split('/').any(|component| {
        component.is_empty() || component.starts_with('.') || component.ends_with(".lock")
    }) {
        return false;
    }
    !name.bytes().any(|byte| {
        byte < b' '
            || byte == 0x7f
            || matches!(byte, b' ' | b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b'\\')
    })
}

fn git_oid_hex_len(object_format: Option<&str>) -> usize {
    if object_format == Some("sha256") {
        64
    } else {
        40
    }
}

fn is_valid_git_oid(value: &str, object_format: Option<&str>) -> bool {
    value.len() == git_oid_hex_len(object_format)
        && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn collect_loose_refs(
    directory: &GitMetadataDirectory,
    directory_label: &str,
    prefix: &str,
    refs: &mut HashMap<String, GitRefValue>,
    object_format: Option<&str>,
) -> Result<(), String> {
    for file_name in directory.list_entries(directory_label)? {
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if name.ends_with(".lock") {
            continue;
        }
        let ref_name = format!("{prefix}/{name}");
        let child_directory_label = format!("Git ref directory {ref_name}");
        match directory.open_directory(name, &child_directory_label) {
            Ok(child_directory) => {
                collect_loose_refs(
                    &child_directory,
                    &child_directory_label,
                    &ref_name,
                    refs,
                    object_format,
                )?;
                continue;
            }
            Err(GitMetadataReadError::NotFound) => continue,
            Err(GitMetadataReadError::NotDirectory) => {}
            Err(error) => return Err(error.into_message(&child_directory_label)),
        }
        if !is_valid_git_ref_name(&ref_name) {
            continue;
        }
        let ref_label = format!("Git ref {ref_name}");
        let value = String::from_utf8(
            directory
                .read_file(name, &ref_label, MAX_GIT_LOOSE_REF_BYTES)
                .map_err(|error| error.into_message(&ref_label))?,
        )
        .map_err(|_| format!("{ref_label} is not valid UTF-8"))?;
        let value = value.trim();
        if let Some(target) = value.strip_prefix("ref: ") {
            refs.insert(ref_name, GitRefValue::Symbolic(target.to_string()));
        } else if is_valid_git_oid(value, object_format) {
            refs.insert(ref_name, GitRefValue::Direct(value.to_string()));
        }
    }
    directory.validate_path_identity(directory_label, "while being read")?;
    Ok(())
}

enum GitRefValue {
    Direct(String),
    Symbolic(String),
}

fn snapshot_git_refs(
    common_dir: &GitMetadataDirectory,
    object_format: Option<&str>,
) -> Result<HashMap<String, GitRefValue>, String> {
    snapshot_git_refs_with_hook(common_dir, object_format, || ())
}

fn snapshot_git_refs_with_hook<F, G>(
    common_dir: &GitMetadataDirectory,
    object_format: Option<&str>,
    after_common_dir_open: F,
) -> Result<HashMap<String, GitRefValue>, String>
where
    F: FnOnce() -> G,
{
    let mut refs = HashMap::new();
    let _hook_guard = after_common_dir_open();
    let packed_refs_label = "packed Git refs";
    match common_dir.read_file("packed-refs", packed_refs_label, MAX_GIT_PACKED_REFS_BYTES) {
        Ok(bytes) => {
            let packed = String::from_utf8(bytes)
                .map_err(|_| format!("{packed_refs_label} is not valid UTF-8"))?;
            for line in packed.lines() {
                if line.is_empty() || line.starts_with('#') || line.starts_with('^') {
                    continue;
                }
                if let Some((oid, name)) = line.split_once(' ') {
                    refs.insert(name.to_string(), GitRefValue::Direct(oid.to_string()));
                }
            }
        }
        Err(GitMetadataReadError::NotFound) => {}
        Err(error) => return Err(error.into_message(packed_refs_label)),
    }
    let refs_directory_label = "Git refs directory";
    match common_dir.open_directory("refs", refs_directory_label) {
        Ok(refs_directory) => {
            collect_loose_refs(
                &refs_directory,
                refs_directory_label,
                "refs",
                &mut refs,
                object_format,
            )?;
        }
        Err(GitMetadataReadError::NotFound) => {}
        Err(error) => return Err(error.into_message(refs_directory_label)),
    }
    common_dir.validate_path_identity("Git common directory", "while being read")?;
    Ok(refs)
}

const MAX_GIT_SHALLOW_BYTES: u64 = 16 * 1024 * 1024;
const MAX_GIT_INFO_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_GIT_REFTABLE_LIST_BYTES: u64 = 1024 * 1024;
const MAX_GIT_REFTABLE_TABLES: usize = 4096;
const MAX_GIT_REFTABLE_TABLE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_GIT_REFTABLE_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Clone, Copy)]
struct GitReftableSnapshotLimits {
    list_bytes: u64,
    tables: usize,
    table_bytes: u64,
    total_bytes: u64,
}

const GIT_REFTABLE_SNAPSHOT_LIMITS: GitReftableSnapshotLimits = GitReftableSnapshotLimits {
    list_bytes: MAX_GIT_REFTABLE_LIST_BYTES,
    tables: MAX_GIT_REFTABLE_TABLES,
    table_bytes: MAX_GIT_REFTABLE_TABLE_BYTES,
    total_bytes: MAX_GIT_REFTABLE_TOTAL_BYTES,
};

fn read_optional_git_metadata_file(
    directory: &GitMetadataDirectory,
    name: &str,
    label: &str,
    max_bytes: u64,
) -> Result<Option<Vec<u8>>, String> {
    match directory.read_file(name, label, max_bytes) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(GitMetadataReadError::NotFound) => Ok(None),
        Err(error) => Err(error.into_message(label)),
    }
}

fn validate_git_shallow(bytes: &[u8], object_format: Option<&str>) -> Result<(), String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| "invalid Git shallow boundary: content is not UTF-8".to_string())?;
    if text.is_empty()
        || text
            .lines()
            .any(|oid| !is_valid_git_oid(oid, object_format))
    {
        return Err("invalid Git shallow boundary".to_string());
    }
    Ok(())
}

fn read_git_shallow(common_dir: &GitMetadataDirectory) -> Result<Option<Vec<u8>>, String> {
    read_optional_git_metadata_file(
        common_dir,
        "shallow",
        "Git shallow boundary",
        MAX_GIT_SHALLOW_BYTES,
    )
}

fn snapshot_git_shallow(
    common_dir: &GitMetadataDirectory,
    destination: &Path,
    object_format: Option<&str>,
) -> Result<(), String> {
    snapshot_git_shallow_with_hook(common_dir, destination, object_format, || ())
}

fn snapshot_git_shallow_with_hook<F, G>(
    common_dir: &GitMetadataDirectory,
    destination: &Path,
    object_format: Option<&str>,
    after_common_dir_open: F,
) -> Result<(), String>
where
    F: FnOnce() -> G,
{
    let _hook_guard = after_common_dir_open();
    let Some(bytes) = read_git_shallow(common_dir)? else {
        return Ok(());
    };
    validate_git_shallow(&bytes, object_format)?;
    std::fs::write(destination.join("shallow"), bytes)
        .map_err(|e| format!("snapshot Git shallow boundary: {e}"))
}

#[cfg(any(windows, test))]
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;

#[cfg(any(windows, test))]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

#[cfg(windows)]
fn metadata_is_reparse_like(metadata: &std::fs::Metadata) -> bool {
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn metadata_is_reparse_like(_metadata: &std::fs::Metadata) -> bool {
    false
}

fn metadata_is_link_like(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink() || metadata_is_reparse_like(metadata)
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct WindowsGitMetadataState {
    volume_serial_number: u32,
    file_index: u64,
    file_attributes: u32,
    file_size: u64,
    last_write_time: u64,
}

#[cfg(any(windows, test))]
fn windows_git_metadata_same_identity(
    before: WindowsGitMetadataState,
    after: WindowsGitMetadataState,
) -> bool {
    before.volume_serial_number == after.volume_serial_number
        && before.file_index == after.file_index
}

#[cfg(any(windows, test))]
fn windows_git_metadata_file_state_matches(
    before: WindowsGitMetadataState,
    after: WindowsGitMetadataState,
) -> bool {
    windows_git_metadata_same_identity(before, after)
        && before.file_attributes == after.file_attributes
        && before.file_size == after.file_size
        && before.last_write_time == after.last_write_time
}

#[cfg(any(windows, test))]
fn windows_git_metadata_directory_state_matches(
    before: WindowsGitMetadataState,
    after: WindowsGitMetadataState,
) -> bool {
    windows_git_metadata_same_identity(before, after)
        && before.file_attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
            == after.file_attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
}

#[cfg(all(not(unix), not(windows)))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct OtherGitMetadataState {
    length: u64,
    modified: SystemTime,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsFileTime {
    low_date_time: u32,
    high_date_time: u32,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsByHandleFileInformation {
    file_attributes: u32,
    creation_time: WindowsFileTime,
    last_access_time: WindowsFileTime,
    last_write_time: WindowsFileTime,
    volume_serial_number: u32,
    file_size_high: u32,
    file_size_low: u32,
    number_of_links: u32,
    file_index_high: u32,
    file_index_low: u32,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsUnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *mut u16,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsObjectAttributes {
    length: u32,
    root_directory: *mut std::ffi::c_void,
    object_name: *mut WindowsUnicodeString,
    attributes: u32,
    security_descriptor: *mut std::ffi::c_void,
    security_quality_of_service: *mut std::ffi::c_void,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsIoStatusBlock {
    status: isize,
    information: usize,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsFileNamesInformation {
    next_entry_offset: u32,
    file_index: u32,
    file_name_length: u32,
    file_name: [u16; 1],
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandle(
        file: *mut std::ffi::c_void,
        information: *mut WindowsByHandleFileInformation,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "ntdll")]
extern "system" {
    fn NtCreateFile(
        file_handle: *mut *mut std::ffi::c_void,
        desired_access: u32,
        object_attributes: *mut WindowsObjectAttributes,
        io_status_block: *mut WindowsIoStatusBlock,
        allocation_size: *mut i64,
        file_attributes: u32,
        share_access: u32,
        create_disposition: u32,
        create_options: u32,
        ea_buffer: *mut std::ffi::c_void,
        ea_length: u32,
    ) -> i32;
    fn NtQueryDirectoryFile(
        file_handle: *mut std::ffi::c_void,
        event: *mut std::ffi::c_void,
        apc_routine: *mut std::ffi::c_void,
        apc_context: *mut std::ffi::c_void,
        io_status_block: *mut WindowsIoStatusBlock,
        file_information: *mut std::ffi::c_void,
        length: u32,
        file_information_class: u32,
        return_single_entry: u8,
        file_name: *mut WindowsUnicodeString,
        restart_scan: u8,
    ) -> i32;
    fn RtlNtStatusToDosError(status: i32) -> u32;
}

#[cfg(all(not(unix), not(windows)))]
fn other_git_metadata_state(
    metadata: &std::fs::Metadata,
    label: &str,
) -> Result<OtherGitMetadataState, String> {
    Ok(OtherGitMetadataState {
        length: metadata.len(),
        modified: metadata
            .modified()
            .map_err(|error| format!("inspect {label} modification time: {error}"))?,
    })
}

#[cfg(windows)]
fn windows_git_metadata_handle_state(
    file: &std::fs::File,
    label: &str,
) -> Result<WindowsGitMetadataState, String> {
    use std::os::windows::io::AsRawHandle;

    let mut information = std::mem::MaybeUninit::<WindowsByHandleFileInformation>::uninit();
    let succeeded =
        unsafe { GetFileInformationByHandle(file.as_raw_handle(), information.as_mut_ptr()) };
    if succeeded == 0 {
        return Err(format!(
            "inspect open {label}: {}",
            std::io::Error::last_os_error()
        ));
    }
    let information = unsafe { information.assume_init() };
    Ok(WindowsGitMetadataState {
        volume_serial_number: information.volume_serial_number,
        file_index: (u64::from(information.file_index_high) << 32)
            | u64::from(information.file_index_low),
        file_attributes: information.file_attributes,
        file_size: (u64::from(information.file_size_high) << 32)
            | u64::from(information.file_size_low),
        last_write_time: (u64::from(information.last_write_time.high_date_time) << 32)
            | u64::from(information.last_write_time.low_date_time),
    })
}

#[cfg(any(test, windows))]
fn windows_git_metadata_child_share_mode() -> u32 {
    const FILE_SHARE_READ: u32 = 0x0001;
    const FILE_SHARE_DELETE: u32 = 0x0004;

    FILE_SHARE_READ | FILE_SHARE_DELETE
}

#[cfg(any(test, windows))]
fn windows_git_metadata_open_error(label: &str, error: u32) -> GitMetadataReadError {
    const ERROR_FILE_NOT_FOUND: u32 = 2;
    const ERROR_PATH_NOT_FOUND: u32 = 3;
    const ERROR_DIRECTORY: u32 = 267;
    const ERROR_SHARING_VIOLATION: u32 = 32;

    if matches!(error, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) {
        GitMetadataReadError::NotFound
    } else if error == ERROR_DIRECTORY {
        GitMetadataReadError::NotDirectory
    } else if error == ERROR_SHARING_VIOLATION {
        format!("{label} changed while being read").into()
    } else {
        format!(
            "open {label}: {}",
            std::io::Error::from_raw_os_error(error as i32)
        )
        .into()
    }
}

#[cfg(windows)]
fn windows_git_metadata_directory_entries(
    directory: &std::fs::File,
    label: &str,
) -> Result<Vec<std::ffi::OsString>, String> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;

    const FILE_NAMES_INFORMATION_CLASS: u32 = 12;
    const STATUS_NO_MORE_FILES: u32 = 0x8000_0006;
    const DIRECTORY_BUFFER_BYTES: usize = 64 * 1024;

    let mut entries = Vec::new();
    let mut restart_scan = 1_u8;
    loop {
        let mut io_status = WindowsIoStatusBlock {
            status: 0,
            information: 0,
        };
        let mut buffer = vec![0_u8; DIRECTORY_BUFFER_BYTES];
        let status = unsafe {
            NtQueryDirectoryFile(
                directory.as_raw_handle(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut io_status,
                buffer.as_mut_ptr().cast(),
                u32::try_from(buffer.len()).expect("directory buffer length fits u32"),
                FILE_NAMES_INFORMATION_CLASS,
                0,
                std::ptr::null_mut(),
                restart_scan,
            )
        };
        restart_scan = 0;
        if status == 0 {
            let returned = io_status.information;
            if returned == 0 {
                break;
            }
            if returned > buffer.len() {
                return Err(format!(
                    "read {label}: Windows returned too much directory data"
                ));
            }
            let mut offset = 0_usize;
            while offset < returned {
                let info = unsafe {
                    &*(buffer[offset..]
                        .as_ptr()
                        .cast::<WindowsFileNamesInformation>())
                };
                let name_units = usize::try_from(info.file_name_length)
                    .expect("Windows directory entry name length fits usize")
                    / std::mem::size_of::<u16>();
                let name =
                    unsafe { std::slice::from_raw_parts(info.file_name.as_ptr(), name_units) };
                let name = std::ffi::OsString::from_wide(name);
                if name != "." && name != ".." {
                    entries.push(name);
                }
                if info.next_entry_offset == 0 {
                    break;
                }
                let next_offset = usize::try_from(info.next_entry_offset)
                    .expect("Windows directory entry offset fits usize");
                if next_offset == 0 {
                    return Err(format!(
                        "read {label}: Windows returned an empty directory entry"
                    ));
                }
                offset = offset
                    .checked_add(next_offset)
                    .ok_or_else(|| format!("read {label}: directory entry offset overflowed"))?;
            }
            continue;
        }
        if u32::from_ne_bytes(status.to_ne_bytes()) == STATUS_NO_MORE_FILES {
            break;
        }
        let error = unsafe { RtlNtStatusToDosError(status) };
        return Err(format!(
            "read {label}: {}",
            std::io::Error::from_raw_os_error(error as i32)
        ));
    }
    Ok(entries)
}

#[cfg(windows)]
fn windows_open_directory_no_follow(path: &Path, label: &str) -> Result<std::fs::File, String> {
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_LIST_DIRECTORY: u32 = 0x0001;
    const FILE_TRAVERSE: u32 = 0x0020;
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const FILE_SHARE_READ: u32 = 0x0001;
    const FILE_SHARE_WRITE: u32 = 0x0002;
    const FILE_SHARE_DELETE: u32 = 0x0004;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

    let mut options = std::fs::OpenOptions::new();
    options
        .read(true)
        .access_mode(FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    options
        .open(path)
        .map_err(|error| format!("open {label} '{}': {error}", path.display()))
}

#[cfg(windows)]
fn windows_open_relative_no_follow(
    directory: &std::fs::File,
    name: &str,
    label: &str,
) -> Result<std::fs::File, GitMetadataReadError> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle};

    const FILE_GENERIC_READ: u32 = 0x0012_0089;
    const FILE_OPEN: u32 = 0x0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0040;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const OBJ_CASE_INSENSITIVE: u32 = 0x0040;

    let mut name = name.encode_utf16().collect::<Vec<_>>();
    if name.iter().any(|unit| *unit == 0) {
        return Err(format!("{label} has an invalid file name").into());
    }
    let byte_length = name
        .len()
        .checked_mul(std::mem::size_of::<u16>())
        .and_then(|length| u16::try_from(length).ok())
        .ok_or_else(|| format!("{label} has an invalid file name"))?;
    let mut unicode_name = WindowsUnicodeString {
        length: byte_length,
        maximum_length: byte_length,
        buffer: name.as_mut_ptr(),
    };
    let mut object_attributes = WindowsObjectAttributes {
        length: u32::try_from(std::mem::size_of::<WindowsObjectAttributes>())
            .expect("Windows object attributes size fits u32"),
        root_directory: directory.as_raw_handle(),
        object_name: &mut unicode_name,
        attributes: OBJ_CASE_INSENSITIVE,
        security_descriptor: std::ptr::null_mut(),
        security_quality_of_service: std::ptr::null_mut(),
    };
    let mut io_status = WindowsIoStatusBlock {
        status: 0,
        information: 0,
    };
    let mut handle = std::ptr::null_mut();
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            FILE_GENERIC_READ,
            &mut object_attributes,
            &mut io_status,
            std::ptr::null_mut(),
            0,
            windows_git_metadata_child_share_mode(),
            FILE_OPEN,
            FILE_SYNCHRONOUS_IO_NONALERT | FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
            0,
        )
    };
    if status < 0 {
        let error = unsafe { RtlNtStatusToDosError(status) };
        return Err(windows_git_metadata_open_error(label, error));
    }
    if handle.is_null() {
        return Err(format!("open {label}: Windows returned an invalid handle").into());
    }
    Ok(unsafe { std::fs::File::from_raw_handle(handle) })
}

#[cfg(windows)]
fn windows_open_relative_directory_no_follow(
    directory: &std::fs::File,
    name: &str,
    label: &str,
) -> Result<std::fs::File, GitMetadataReadError> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle};

    const FILE_LIST_DIRECTORY: u32 = 0x0001;
    const FILE_TRAVERSE: u32 = 0x0020;
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const FILE_OPEN: u32 = 0x0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0020;
    const FILE_DIRECTORY_FILE: u32 = 0x0001;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const OBJ_CASE_INSENSITIVE: u32 = 0x0040;

    let mut name = name.encode_utf16().collect::<Vec<_>>();
    if name.iter().any(|unit| *unit == 0) {
        return Err(format!("{label} has an invalid file name").into());
    }
    let byte_length = name
        .len()
        .checked_mul(std::mem::size_of::<u16>())
        .and_then(|length| u16::try_from(length).ok())
        .ok_or_else(|| format!("{label} has an invalid file name"))?;
    let mut unicode_name = WindowsUnicodeString {
        length: byte_length,
        maximum_length: byte_length,
        buffer: name.as_mut_ptr(),
    };
    let mut object_attributes = WindowsObjectAttributes {
        length: u32::try_from(std::mem::size_of::<WindowsObjectAttributes>())
            .expect("Windows object attributes size fits u32"),
        root_directory: directory.as_raw_handle(),
        object_name: &mut unicode_name,
        attributes: OBJ_CASE_INSENSITIVE,
        security_descriptor: std::ptr::null_mut(),
        security_quality_of_service: std::ptr::null_mut(),
    };
    let mut io_status = WindowsIoStatusBlock {
        status: 0,
        information: 0,
    };
    let mut handle = std::ptr::null_mut();
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            &mut object_attributes,
            &mut io_status,
            std::ptr::null_mut(),
            0,
            windows_git_metadata_child_share_mode(),
            FILE_OPEN,
            FILE_SYNCHRONOUS_IO_NONALERT | FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
            0,
        )
    };
    if status < 0 {
        let error = unsafe { RtlNtStatusToDosError(status) };
        return Err(windows_git_metadata_open_error(label, error));
    }
    if handle.is_null() {
        return Err(format!("open {label}: Windows returned an invalid handle").into());
    }
    Ok(unsafe { std::fs::File::from_raw_handle(handle) })
}

#[derive(Debug, Eq, PartialEq)]
enum GitMetadataReadError {
    TooLarge,
    /// The child does not exist, determined the same way the read itself
    /// resolves the child (relative to the pinned directory handle, not a
    /// second, separately racy path lookup). Only meaningful for optional
    /// markers like `commondir`; required markers like `HEAD` still treat
    /// this as an error via [`Self::into_message`].
    NotFound,
    NotDirectory,
    Other(String),
}

impl From<String> for GitMetadataReadError {
    fn from(error: String) -> Self {
        Self::Other(error)
    }
}

impl GitMetadataReadError {
    fn into_message(self, label: &str) -> String {
        match self {
            Self::TooLarge => format!("{label} is too large"),
            Self::NotFound => format!("{label} does not exist"),
            Self::NotDirectory => format!("{label} is not a real directory"),
            Self::Other(error) => error,
        }
    }
}

#[cfg(all(not(unix), not(windows)))]
fn read_bounded_git_metadata_file(
    path: &Path,
    label: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, GitMetadataReadError> {
    let before = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(GitMetadataReadError::NotFound);
        }
        Err(error) => return Err(format!("inspect {label}: {error}").into()),
    };
    if metadata_is_link_like(&before) || !before.is_file() {
        return Err(format!("{label} is not a regular file").into());
    }
    if before.len() > max_bytes {
        return Err(GitMetadataReadError::TooLarge);
    }
    let path_before_state = other_git_metadata_state(&before, label)?;

    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    let mut file = options
        .open(path)
        .map_err(|error| format!("open {label}: {error}"))?;
    let handle_before_metadata = file
        .metadata()
        .map_err(|error| format!("inspect open {label}: {error}"))?;
    if metadata_is_link_like(&handle_before_metadata) || !handle_before_metadata.is_file() {
        return Err(format!("{label} is not a regular file").into());
    }
    if handle_before_metadata.len() > max_bytes {
        return Err(GitMetadataReadError::TooLarge);
    }
    let handle_before_state = other_git_metadata_state(&handle_before_metadata, label)?;
    if path_before_state != handle_before_state {
        return Err(format!("{label} changed while being opened").into());
    }

    let read_limit = max_bytes
        .checked_add(1)
        .ok_or_else(|| format!("{label} byte limit is invalid"))?;
    let initial_capacity = usize::try_from(handle_before_metadata.len())
        .map_err(|_| GitMetadataReadError::TooLarge)?;
    let mut bytes = Vec::with_capacity(initial_capacity);
    std::io::Read::by_ref(&mut file)
        .take(read_limit)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read {label}: {error}"))?;

    let handle_after_metadata = file
        .metadata()
        .map_err(|error| format!("inspect open {label} after reading: {error}"))?;
    if metadata_is_link_like(&handle_after_metadata) || !handle_after_metadata.is_file() {
        return Err(format!("{label} changed while being read").into());
    }
    let handle_after_state = other_git_metadata_state(&handle_after_metadata, label)?;
    if handle_before_state != handle_after_state {
        return Err(format!("{label} changed while being read").into());
    }
    let bytes_read = u64::try_from(bytes.len()).map_err(|_| GitMetadataReadError::TooLarge)?;
    if bytes_read > max_bytes {
        return Err(GitMetadataReadError::TooLarge);
    }

    let after = std::fs::symlink_metadata(path)
        .map_err(|error| format!("inspect {label} after reading: {error}"))?;
    if metadata_is_link_like(&after) || !after.is_file() {
        return Err(format!("{label} changed while being read").into());
    }
    let path_after_state = other_git_metadata_state(&after, label)?;
    if path_before_state != path_after_state || path_after_state != handle_after_state {
        return Err(format!("{label} changed while being read").into());
    }
    Ok(bytes)
}

fn validate_git_metadata_child_name(name: &str, label: &str) -> Result<(), String> {
    if name.is_empty() || Path::new(name).file_name().and_then(OsStr::to_str) != Some(name) {
        return Err(format!("{label} has an invalid file name"));
    }
    Ok(())
}

#[cfg(test)]
fn record_git_metadata_read_limit(max_bytes: u64) {
    TEST_GIT_METADATA_READ_LIMITS.with(|limits| limits.borrow_mut().push(max_bytes));
}

#[cfg(not(test))]
fn record_git_metadata_read_limit(_max_bytes: u64) {}

#[cfg(any(target_os = "macos", target_os = "ios"))]
unsafe fn git_directory_errno_location() -> *mut i32 {
    libc::__error()
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn git_directory_errno_location() -> *mut i32 {
    libc::__errno_location()
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "linux",
    target_os = "android"
)))]
unsafe fn git_directory_errno_location() -> *mut i32 {
    std::ptr::null_mut()
}

#[cfg(unix)]
fn clear_git_directory_errno() {
    unsafe {
        let errno = git_directory_errno_location();
        if !errno.is_null() {
            *errno = 0;
        }
    }
}

#[cfg(unix)]
fn git_directory_errno() -> Option<i32> {
    unsafe {
        let errno = git_directory_errno_location();
        (!errno.is_null()).then(|| *errno)
    }
}

#[cfg(unix)]
fn git_metadata_directory_entries(
    directory: &std::fs::File,
    label: &str,
) -> Result<Vec<std::ffi::OsString>, String> {
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStringExt;

    let current = CString::new(".").expect("static directory name");
    let duplicate = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            current.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if duplicate < 0 {
        return Err(format!(
            "open {label} stream: {}",
            std::io::Error::last_os_error()
        ));
    }
    let stream = unsafe { libc::fdopendir(duplicate) };
    if stream.is_null() {
        let error = std::io::Error::last_os_error();
        unsafe {
            libc::close(duplicate);
        }
        return Err(format!("read {label}: {error}"));
    }
    let mut entries = Vec::new();
    let mut read_error = None;
    loop {
        clear_git_directory_errno();
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            if let Some(errno) = git_directory_errno().filter(|errno| *errno != 0) {
                read_error = Some(std::io::Error::from_raw_os_error(errno));
            }
            break;
        }
        let bytes = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes();
        if bytes == b"." || bytes == b".." {
            continue;
        }
        entries.push(std::ffi::OsString::from_vec(bytes.to_vec()));
    }
    let close_error = if unsafe { libc::closedir(stream) } != 0 {
        Some(std::io::Error::last_os_error())
    } else {
        None
    };
    if let Some(error) = read_error {
        return Err(format!("read {label}: {error}"));
    }
    if let Some(error) = close_error {
        return Err(format!("close {label} stream: {}", error));
    }
    Ok(entries)
}

#[cfg(not(unix))]
fn git_metadata_path_entries(path: &Path, label: &str) -> Result<Vec<std::ffi::OsString>, String> {
    std::fs::read_dir(path)
        .map_err(|error| format!("read {label}: {error}"))?
        .map(|entry| {
            entry
                .map(|entry| entry.file_name())
                .map_err(|error| format!("read {label} entry: {error}"))
        })
        .collect()
}

#[cfg(unix)]
struct GitMetadataDirectory {
    path: PathBuf,
    directory: std::fs::File,
    state: FileState,
}

#[cfg(unix)]
impl GitMetadataDirectory {
    fn open(path: &Path, label: &str) -> Result<Self, String> {
        let directory = open_directory_no_follow(path, label)?;
        let state =
            file_state(&directory).map_err(|error| format!("inspect open {label}: {error}"))?;
        if state.mode & u32::from(libc::S_IFMT) != u32::from(libc::S_IFDIR) {
            return Err(format!("{label} is not a real directory"));
        }
        Ok(Self {
            path: path.to_path_buf(),
            directory,
            state,
        })
    }

    fn read_file(
        &self,
        name: &str,
        label: &str,
        max_bytes: u64,
    ) -> Result<Vec<u8>, GitMetadataReadError> {
        record_git_metadata_read_limit(max_bytes);
        validate_git_metadata_child_name(name, label)?;
        let name = CString::new(name).map_err(|_| format!("{label} has an invalid file name"))?;
        let fd = unsafe {
            libc::openat(
                self.directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
            )
        };
        if fd < 0 {
            let error = std::io::Error::last_os_error();
            if matches!(error.raw_os_error(), Some(libc::ELOOP)) {
                return Err(format!("{label} is not a regular file").into());
            }
            if matches!(error.raw_os_error(), Some(libc::ENOENT)) {
                return Err(GitMetadataReadError::NotFound);
            }
            return Err(format!("open {label}: {error}").into());
        }
        let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
        let before = file_state(&file).map_err(|error| format!("inspect open {label}: {error}"))?;
        if before.mode & u32::from(libc::S_IFMT) != u32::from(libc::S_IFREG) {
            return Err(format!("{label} is not a regular file").into());
        }
        if before.size > max_bytes {
            return Err(GitMetadataReadError::TooLarge);
        }

        let read_limit = max_bytes
            .checked_add(1)
            .ok_or_else(|| format!("{label} byte limit is invalid"))?;
        let initial_capacity =
            usize::try_from(before.size).map_err(|_| GitMetadataReadError::TooLarge)?;
        let mut bytes = Vec::with_capacity(initial_capacity);
        std::io::Read::by_ref(&mut file)
            .take(read_limit)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("read {label}: {error}"))?;

        let after = file_state(&file)
            .map_err(|error| format!("inspect open {label} after reading: {error}"))?;
        if before != after {
            return Err(format!("{label} changed while being read").into());
        }
        let bytes_read = u64::try_from(bytes.len()).map_err(|_| GitMetadataReadError::TooLarge)?;
        if bytes_read > max_bytes {
            return Err(GitMetadataReadError::TooLarge);
        }
        Ok(bytes)
    }

    fn open_directory(&self, name: &str, label: &str) -> Result<Self, GitMetadataReadError> {
        use std::os::fd::{AsRawFd, FromRawFd};

        validate_git_metadata_child_name(name, label)?;
        let child_name = name.to_string();
        let name = CString::new(name).map_err(|_| format!("{label} has an invalid file name"))?;
        let fd = unsafe {
            libc::openat(
                self.directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY
                    | libc::O_CLOEXEC
                    | libc::O_DIRECTORY
                    | libc::O_NOFOLLOW
                    | libc::O_NONBLOCK,
            )
        };
        if fd < 0 {
            let error = std::io::Error::last_os_error();
            if matches!(error.raw_os_error(), Some(libc::ELOOP)) {
                return Err(GitMetadataReadError::NotDirectory);
            }
            if matches!(error.raw_os_error(), Some(libc::ENOENT)) {
                return Err(GitMetadataReadError::NotFound);
            }
            if matches!(error.raw_os_error(), Some(libc::ENOTDIR)) {
                return Err(GitMetadataReadError::NotDirectory);
            }
            return Err(format!("open {label}: {error}").into());
        }
        let directory = unsafe { std::fs::File::from_raw_fd(fd) };
        let state =
            file_state(&directory).map_err(|error| format!("inspect open {label}: {error}"))?;
        if state.mode & u32::from(libc::S_IFMT) != u32::from(libc::S_IFDIR) {
            return Err(GitMetadataReadError::NotDirectory);
        }
        Ok(Self {
            path: self.path.join(child_name),
            directory,
            state,
        })
    }

    fn list_entries(&self, label: &str) -> Result<Vec<std::ffi::OsString>, String> {
        git_metadata_directory_entries(&self.directory, label)
    }

    fn validate(&self, label: &str) -> Result<(), String> {
        let after = file_state(&self.directory)
            .map_err(|error| format!("inspect open {label} after reading: {error}"))?;
        if !same_identity(self.state, after)
            || after.mode & u32::from(libc::S_IFMT) != u32::from(libc::S_IFDIR)
        {
            return Err(format!("{label} changed while being read"));
        }
        Ok(())
    }

    fn validate_path_identity(&self, label: &str, action: &str) -> Result<(), String> {
        let reopened = Self::open(&self.path, label)
            .map_err(|error| format!("{label} changed {action}: {error}"))?;
        if !same_identity(self.state, reopened.state)
            || reopened.state.mode & u32::from(libc::S_IFMT) != u32::from(libc::S_IFDIR)
        {
            return Err(format!("{label} changed {action}"));
        }
        Ok(())
    }
}

#[cfg(windows)]
struct GitMetadataDirectory {
    path: PathBuf,
    directory: std::fs::File,
    state: WindowsGitMetadataState,
}

#[cfg(windows)]
impl GitMetadataDirectory {
    fn open(path: &Path, label: &str) -> Result<Self, String> {
        let directory = windows_open_directory_no_follow(path, label)?;
        let state = windows_git_metadata_handle_state(&directory, label)?;
        if state.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || state.file_attributes & FILE_ATTRIBUTE_DIRECTORY == 0
        {
            return Err(format!("{label} is not a real directory"));
        }
        Ok(Self {
            path: path.to_path_buf(),
            directory,
            state,
        })
    }

    fn read_file(
        &self,
        name: &str,
        label: &str,
        max_bytes: u64,
    ) -> Result<Vec<u8>, GitMetadataReadError> {
        record_git_metadata_read_limit(max_bytes);

        validate_git_metadata_child_name(name, label)?;
        let mut file = windows_open_relative_no_follow(&self.directory, name, label)?;
        let before = windows_git_metadata_handle_state(&file, label)?;
        if before.file_attributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err(format!("{label} is not a regular file").into());
        }
        if before.file_size > max_bytes {
            return Err(GitMetadataReadError::TooLarge);
        }

        let read_limit = max_bytes
            .checked_add(1)
            .ok_or_else(|| format!("{label} byte limit is invalid"))?;
        let initial_capacity =
            usize::try_from(before.file_size).map_err(|_| GitMetadataReadError::TooLarge)?;
        let mut bytes = Vec::with_capacity(initial_capacity);
        std::io::Read::by_ref(&mut file)
            .take(read_limit)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("read {label}: {error}"))?;

        let after = windows_git_metadata_handle_state(&file, label)?;
        if !windows_git_metadata_file_state_matches(before, after)
            || after.file_attributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)
                != 0
        {
            return Err(format!("{label} changed while being read").into());
        }
        let bytes_read = u64::try_from(bytes.len()).map_err(|_| GitMetadataReadError::TooLarge)?;
        if bytes_read > max_bytes {
            return Err(GitMetadataReadError::TooLarge);
        }
        Ok(bytes)
    }

    fn open_directory(&self, name: &str, label: &str) -> Result<Self, GitMetadataReadError> {
        validate_git_metadata_child_name(name, label)?;
        let directory = windows_open_relative_directory_no_follow(&self.directory, name, label)?;
        let state = windows_git_metadata_handle_state(&directory, label)?;
        if state.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || state.file_attributes & FILE_ATTRIBUTE_DIRECTORY == 0
        {
            return Err(GitMetadataReadError::NotDirectory);
        }
        Ok(Self {
            path: self.path.join(name),
            directory,
            state,
        })
    }

    fn list_entries(&self, label: &str) -> Result<Vec<std::ffi::OsString>, String> {
        windows_git_metadata_directory_entries(&self.directory, label)
    }

    fn validate(&self, label: &str) -> Result<(), String> {
        let after = windows_git_metadata_handle_state(&self.directory, label)?;
        if !windows_git_metadata_directory_state_matches(self.state, after)
            || after.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || after.file_attributes & FILE_ATTRIBUTE_DIRECTORY == 0
        {
            return Err(format!("{label} changed while being read"));
        }
        Ok(())
    }

    fn validate_path_identity(&self, label: &str, action: &str) -> Result<(), String> {
        let reopened = Self::open(&self.path, label)
            .map_err(|error| format!("{label} changed {action}: {error}"))?;
        if !windows_git_metadata_directory_state_matches(self.state, reopened.state) {
            return Err(format!("{label} changed {action}"));
        }
        Ok(())
    }
}

#[cfg(all(not(unix), not(windows)))]
struct GitMetadataDirectory {
    path: PathBuf,
    state: OtherGitMetadataState,
}

#[cfg(all(not(unix), not(windows)))]
impl GitMetadataDirectory {
    fn open(path: &Path, label: &str) -> Result<Self, String> {
        let metadata =
            std::fs::symlink_metadata(path).map_err(|error| format!("inspect {label}: {error}"))?;
        if metadata_is_link_like(&metadata) || !metadata.is_dir() {
            return Err(format!("{label} is not a real directory"));
        }
        let state = other_git_metadata_state(&metadata, label)?;
        Ok(Self {
            path: path.to_path_buf(),
            state,
        })
    }

    fn read_file(
        &self,
        name: &str,
        label: &str,
        max_bytes: u64,
    ) -> Result<Vec<u8>, GitMetadataReadError> {
        record_git_metadata_read_limit(max_bytes);
        validate_git_metadata_child_name(name, label)?;
        read_bounded_git_metadata_file(&self.path.join(name), label, max_bytes)
    }

    fn validate(&self, label: &str) -> Result<(), String> {
        let metadata = std::fs::symlink_metadata(&self.path)
            .map_err(|error| format!("inspect {label} after reading: {error}"))?;
        if metadata_is_link_like(&metadata) || !metadata.is_dir() {
            return Err(format!("{label} changed while being read"));
        }
        let after = other_git_metadata_state(&metadata, label)?;
        if self.state != after {
            return Err(format!("{label} changed while being read"));
        }
        Ok(())
    }

    fn open_directory(&self, name: &str, label: &str) -> Result<Self, GitMetadataReadError> {
        validate_git_metadata_child_name(name, label)?;
        let path = self.path.join(name);
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(GitMetadataReadError::NotFound);
            }
            Err(error) => return Err(format!("inspect {label}: {error}").into()),
        };
        if metadata_is_link_like(&metadata) || !metadata.is_dir() {
            return Err(GitMetadataReadError::NotDirectory);
        }
        let state = other_git_metadata_state(&metadata, label)?;
        Ok(Self { path, state })
    }

    fn list_entries(&self, label: &str) -> Result<Vec<std::ffi::OsString>, String> {
        git_metadata_path_entries(&self.path, label)
    }

    fn validate_path_identity(&self, label: &str, action: &str) -> Result<(), String> {
        let reopened = Self::open(&self.path, label)
            .map_err(|error| format!("{label} changed {action}: {error}"))?;
        if self.state != reopened.state {
            return Err(format!("{label} changed {action}"));
        }
        Ok(())
    }
}

fn open_git_info_directory(
    git_dir: &GitMetadataDirectory,
) -> Result<Option<GitMetadataDirectory>, String> {
    match git_dir.open_directory("info", "Git info directory") {
        Ok(directory) => Ok(Some(directory)),
        Err(GitMetadataReadError::NotFound) => Ok(None),
        Err(error) => Err(error.into_message("Git info directory")),
    }
}

fn read_git_info_file_from_handle(
    git_dir: &GitMetadataDirectory,
    name: &str,
) -> Result<Option<Vec<u8>>, String> {
    let Some(info_dir) = open_git_info_directory(git_dir)? else {
        return Ok(None);
    };
    read_optional_git_metadata_file(
        &info_dir,
        name,
        &format!("Git info/{name}"),
        MAX_GIT_INFO_FILE_BYTES,
    )
}

#[cfg(test)]
fn read_git_info_file(git_dir: &Path, name: &str) -> Result<Option<Vec<u8>>, String> {
    let git_dir = GitMetadataDirectory::open(git_dir, "Git directory")?;
    read_git_info_file_from_handle(&git_dir, name)
}

fn snapshot_git_info_file(
    source_git_dir: &GitMetadataDirectory,
    destination: &Path,
    name: &str,
) -> Result<(), String> {
    let Some(bytes) = read_git_info_file_from_handle(source_git_dir, name)? else {
        return Ok(());
    };
    let info_dir = destination.join("info");
    std::fs::create_dir_all(&info_dir)
        .map_err(|e| format!("create isolated Git info directory: {e}"))?;
    std::fs::write(info_dir.join(name), bytes).map_err(|e| format!("snapshot Git info/{name}: {e}"))
}

fn snapshot_trusted_git_info(
    source_git_dir: &GitMetadataDirectory,
    destination: &Path,
) -> Result<(), String> {
    snapshot_trusted_git_info_with_hook(source_git_dir, destination, || ())
}

fn snapshot_trusted_git_info_with_hook<F, G>(
    source_git_dir: &GitMetadataDirectory,
    destination: &Path,
    after_common_dir_open: F,
) -> Result<(), String>
where
    F: FnOnce() -> G,
{
    let _hook_guard = after_common_dir_open();
    snapshot_git_info_file(source_git_dir, destination, "attributes")?;
    snapshot_git_info_file(source_git_dir, destination, "exclude")
}

fn resolve_git_ref(refs: &HashMap<String, GitRefValue>, name: &str) -> Option<String> {
    let mut current = name;
    let mut remaining = refs.len().saturating_add(1);
    while remaining > 0 {
        match refs.get(current)? {
            GitRefValue::Direct(oid) => return Some(oid.clone()),
            GitRefValue::Symbolic(target) => current = target,
        }
        remaining -= 1;
    }
    None
}

fn is_valid_git_reftable_table_name(name: &str) -> bool {
    fn is_windows_device_alias(stem: &str) -> bool {
        let stem = stem.trim_end_matches(|character| character == ' ' || character == '.');
        if ["CON", "PRN", "AUX", "NUL", "CLOCK$", "CONIN$", "CONOUT$"]
            .iter()
            .any(|alias| stem.eq_ignore_ascii_case(alias))
        {
            return true;
        }

        let bytes = stem.as_bytes();
        let Some(prefix) = bytes.get(..3) else {
            return false;
        };
        if !prefix.eq_ignore_ascii_case(b"COM") && !prefix.eq_ignore_ascii_case(b"LPT") {
            return false;
        }

        matches!(
            &stem[3..],
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        )
    }

    if name.ends_with([' ', '.'])
        || name.chars().any(|character| {
            character.is_ascii_control()
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
        })
    {
        return false;
    }

    let Some(stem) = name
        .strip_suffix(".ref")
        .or_else(|| name.strip_suffix(".log"))
    else {
        return false;
    };

    !stem.is_empty() && !is_windows_device_alias(name.split('.').next().unwrap_or_default())
}

fn snapshot_git_reftable_with_limits_and_hook<F, G>(
    source: &Path,
    destination: &Path,
    limits: GitReftableSnapshotLimits,
    after_directory_open: F,
) -> Result<(), String>
where
    F: FnOnce() -> G,
{
    let directory = GitMetadataDirectory::open(source, "Git reftable directory")?;
    let hook_guard = after_directory_open();

    let list_label = "Git reftable table list";
    let list_bytes = directory
        .read_file("tables.list", list_label, limits.list_bytes)
        .map_err(|error| error.into_message(list_label))?;
    let tables = std::str::from_utf8(&list_bytes)
        .map_err(|_| "Git reftable table list is not UTF-8".to_string())?;
    let mut names = Vec::new();
    for table in tables.lines().filter(|table| !table.is_empty()) {
        if names.len() >= limits.tables {
            return Err("Git reftable table list contains too many tables".to_string());
        }
        if Path::new(table).file_name().and_then(OsStr::to_str) != Some(table) {
            return Err("Git reftable table list contains an invalid path".to_string());
        }
        if !is_valid_git_reftable_table_name(table) {
            return Err("Git reftable table list contains an invalid table name".to_string());
        }
        names.push(table);
    }

    let mut snapshots = Vec::with_capacity(names.len());
    let mut total_bytes = 0_u64;
    for table in names {
        let remaining_bytes = limits
            .total_bytes
            .checked_sub(total_bytes)
            .ok_or_else(|| "Git reftable aggregate size is too large".to_string())?;
        let read_limit = limits.table_bytes.min(remaining_bytes);
        let aggregate_limited = remaining_bytes < limits.table_bytes;
        let label = format!("Git reftable table {table}");
        let bytes = match directory.read_file(table, &label, read_limit) {
            Ok(bytes) => bytes,
            Err(GitMetadataReadError::TooLarge) if aggregate_limited => {
                return Err("Git reftable aggregate size is too large".to_string());
            }
            Err(error) => return Err(error.into_message(&label)),
        };
        let table_bytes = u64::try_from(bytes.len())
            .map_err(|_| "Git reftable aggregate size overflowed".to_string())?;
        total_bytes = total_bytes
            .checked_add(table_bytes)
            .ok_or_else(|| "Git reftable aggregate size overflowed".to_string())?;
        if total_bytes > limits.total_bytes {
            return Err("Git reftable aggregate size is too large".to_string());
        }
        snapshots.push((table.to_string(), bytes));
    }

    drop(hook_guard);
    directory.validate("Git reftable directory")?;

    std::fs::create_dir_all(destination)
        .map_err(|error| format!("create isolated Git reftable directory: {error}"))?;
    for (table, bytes) in snapshots {
        std::fs::write(destination.join(&table), bytes)
            .map_err(|error| format!("snapshot Git reftable table {table}: {error}"))?;
    }
    std::fs::write(destination.join("tables.list"), list_bytes)
        .map_err(|error| format!("snapshot Git reftable table list: {error}"))
}

fn snapshot_git_reftable_with_limits(
    source: &Path,
    destination: &Path,
    limits: GitReftableSnapshotLimits,
) -> Result<(), String> {
    snapshot_git_reftable_with_limits_and_hook(source, destination, limits, || ())
}

fn snapshot_git_reftable(source: &Path, destination: &Path) -> Result<(), String> {
    snapshot_git_reftable_with_limits(source, destination, GIT_REFTABLE_SNAPSHOT_LIMITS)
}

fn snapshot_git_index(
    git_dir: &GitMetadataDirectory,
    destination_git_dir: &Path,
) -> Result<(), String> {
    snapshot_git_index_with_hook(git_dir, destination_git_dir, || ())
}

fn snapshot_git_index_with_hook<F, G>(
    git_dir: &GitMetadataDirectory,
    destination_git_dir: &Path,
    after_git_dir_open: F,
) -> Result<(), String>
where
    F: FnOnce() -> G,
{
    let _hook_guard = after_git_dir_open();
    let Some(bytes) =
        read_optional_git_metadata_file(git_dir, "index", "Git index", MAX_GIT_INDEX_BYTES)?
    else {
        return Ok(());
    };
    git_dir.validate("Git directory")?;
    std::fs::write(destination_git_dir.join("index"), bytes)
        .map_err(|error| format!("snapshot Git index: {error}"))
}

struct GitAlternatesHandoff {}

const MAX_GIT_OBJECT_FILE_BYTES: u64 = 1024 * 1024 * 1024;

fn snapshot_git_objects(
    objects_directory: &GitMetadataDirectory,
    destination_git_dir: &Path,
) -> Result<(), String> {
    snapshot_git_objects_with_hook(objects_directory, destination_git_dir, || ())
}

fn snapshot_git_objects_with_hook<F, G>(
    objects_directory: &GitMetadataDirectory,
    destination_git_dir: &Path,
    after_objects_dir_open: F,
) -> Result<(), String>
where
    F: FnOnce() -> G,
{
    let mut visited = std::collections::HashSet::new();
    let _hook_guard = after_objects_dir_open();
    snapshot_git_objects_from_directory(
        objects_directory,
        &destination_git_dir.join("objects"),
        &mut visited,
    )
}

fn snapshot_git_objects_from_directory(
    objects_directory: &GitMetadataDirectory,
    destination_objects_dir: &Path,
    visited: &mut std::collections::HashSet<PathBuf>,
) -> Result<(), String> {
    if !visited.insert(objects_directory.path.clone()) {
        return Ok(());
    }
    std::fs::create_dir_all(destination_objects_dir)
        .map_err(|error| format!("create isolated Git objects directory: {error}"))?;
    copy_git_objects_directory_tree(
        objects_directory,
        destination_objects_dir,
        "Git objects directory",
    )?;
    snapshot_git_alternate_object_directories(objects_directory, destination_objects_dir, visited)
}

fn copy_git_objects_directory_tree(
    source_directory: &GitMetadataDirectory,
    destination_directory: &Path,
    label: &str,
) -> Result<(), String> {
    for entry in source_directory.list_entries(label)? {
        let name = entry
            .to_str()
            .ok_or_else(|| format!("{label} contains a non-utf8 entry name"))?;
        if name == "alternates"
            && source_directory
                .path
                .file_name()
                .and_then(std::ffi::OsStr::to_str)
                == Some("info")
        {
            continue;
        }
        let child_label = format!("{label} entry {name}");
        match source_directory.open_directory(name, &child_label) {
            Ok(child_directory) => {
                let child_destination = destination_directory.join(name);
                std::fs::create_dir_all(&child_destination)
                    .map_err(|error| format!("create isolated {child_label}: {error}"))?;
                copy_git_objects_directory_tree(
                    &child_directory,
                    &child_destination,
                    &child_label,
                )?;
                child_directory.validate(&child_label)?;
            }
            Err(GitMetadataReadError::NotFound) => {
                return Err(format!("{child_label} disappeared while being read"));
            }
            Err(_) => {
                let bytes = source_directory
                    .read_file(name, &child_label, MAX_GIT_OBJECT_FILE_BYTES)
                    .map_err(|error| error.into_message(&child_label))?;
                std::fs::write(destination_directory.join(name), bytes)
                    .map_err(|error| format!("write isolated {child_label}: {error}"))?;
            }
        }
    }
    source_directory.validate(label)
}

fn snapshot_git_alternate_object_directories(
    objects_directory: &GitMetadataDirectory,
    destination_objects_dir: &Path,
    visited: &mut std::collections::HashSet<PathBuf>,
) -> Result<(), String> {
    let info_directory =
        match objects_directory.open_directory("info", "Git objects info directory") {
            Ok(directory) => directory,
            Err(GitMetadataReadError::NotFound) => return Ok(()),
            Err(error) => return Err(error.into_message("Git objects info directory")),
        };
    let alternates = match info_directory.read_file(
        "alternates",
        "Git alternates file",
        MAX_GIT_INFO_FILE_BYTES,
    ) {
        Ok(bytes) => bytes,
        Err(GitMetadataReadError::NotFound) => return Ok(()),
        Err(error) => return Err(error.into_message("Git alternates file")),
    };
    let alternates = String::from_utf8(alternates)
        .map_err(|_| "Git alternates file is not valid utf-8".to_string())?;
    for alternate in alternates
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        let alternate_path = Path::new(alternate);
        let alternate_path = if alternate_path.is_absolute() {
            normalize_git_metadata_path(alternate_path)
        } else {
            normalize_git_metadata_path(&objects_directory.path.join(alternate_path))
        };
        let alternate_directory =
            GitMetadataDirectory::open(&alternate_path, "Git alternate objects directory")?;
        snapshot_git_objects_from_directory(
            &alternate_directory,
            destination_objects_dir,
            visited,
        )?;
    }
    info_directory.validate("Git objects info directory")?;
    Ok(())
}

fn isolated_git_metadata_command(root: &str, git_dir: &Path) -> std::process::Command {
    let mut command = git_command(root);
    command
        .env("GIT_DIR", git_dir)
        .env("GIT_OBJECT_DIRECTORY", git_dir.join("objects"))
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_CONFIG_SYSTEM", git_dir.join("empty-config"))
        .env("GIT_CONFIG_GLOBAL", git_dir.join("empty-config"))
        .env_remove("GIT_CONFIG_NOSYSTEM");
    command
}

fn resolve_isolated_git_attribute_source_with_hook<F>(
    root: &str,
    git_dir: &Path,
    before_spawn: &mut F,
) -> Result<Option<String>, String>
where
    F: FnMut(),
{
    let mut command = isolated_git_metadata_command(root, git_dir);
    before_spawn();
    let output = command
        .args(["rev-parse", "--verify", "HEAD"])
        .output()
        .map_err(|e| format!("resolve isolated Git attribute source: {e}"))?;
    if !output.status.success() {
        return Ok(None);
    }
    let source = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if source.is_empty() {
        Ok(None)
    } else {
        Ok(Some(source))
    }
}

fn create_empty_git_attribute_source_with_hook<F>(
    root: &str,
    git_dir: &Path,
    before_spawn: &mut F,
) -> Result<String, String>
where
    F: FnMut(),
{
    let mut command = isolated_git_metadata_command(root, git_dir);
    before_spawn();
    let mut child = command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .args(["hash-object", "-t", "tree", "-w", "--stdin"])
        .spawn()
        .map_err(|e| format!("create empty Git attribute tree: {e}"))?;
    drop(child.stdin.take());
    let output = child
        .wait_with_output()
        .map_err(|e| format!("create empty Git attribute tree: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "create empty Git attribute tree: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn is_null_git_oid(value: &str, object_format: Option<&str>) -> bool {
    value.len() == git_oid_hex_len(object_format) && value.bytes().all(|byte| byte == b'0')
}

fn snapshotted_git_attribute_source(
    actual_head: &str,
    refs: &HashMap<String, GitRefValue>,
    object_format: Option<&str>,
) -> Option<String> {
    let head = actual_head.trim();
    if let Some(name) = head.strip_prefix("ref: ") {
        return resolve_git_ref(refs, name).filter(|oid| !is_null_git_oid(oid, object_format));
    }
    (!head.is_empty() && !is_null_git_oid(head, object_format)).then(|| head.to_string())
}

fn validate_git_ref_storage(
    ref_storage: &str,
    detected_format: Result<String, String>,
) -> Result<(), String> {
    match ref_storage {
        "files" => Ok(()),
        "reftable" => match detected_format {
            Ok(format) if format.trim() == "reftable" => Ok(()),
            Ok(format) => Err(format!(
                "installed Git does not support reftable ref storage: reported {}",
                format.trim()
            )),
            Err(error) => Err(format!(
                "installed Git does not support reftable ref storage: {error}"
            )),
        },
        _ => Err(format!("unsupported Git ref storage: {ref_storage}")),
    }
}

fn normalize_git_line_ending_config(key: &str, value: &str) -> Result<String, String> {
    let value = value.trim().to_ascii_lowercase();
    let normalized = match key {
        "core.autocrlf" => match value.as_str() {
            "" | "true" | "yes" | "on" | "1" => "true",
            "false" | "no" | "off" | "0" => "false",
            "input" => "input",
            _ => return Err("git config core.autocrlf has an invalid value".to_string()),
        },
        "core.eol" => match value.as_str() {
            "lf" => "lf",
            "crlf" => "crlf",
            "native" => "native",
            _ => return Err("git config core.eol has an invalid value".to_string()),
        },
        "core.safecrlf" => match value.as_str() {
            "" | "true" | "yes" | "on" | "1" => "true",
            "false" | "no" | "off" | "0" => "false",
            "warn" => "warn",
            _ => return Err("git config core.safecrlf has an invalid value".to_string()),
        },
        _ => return Err("unsupported Git line-ending config key".to_string()),
    };
    Ok(normalized.to_string())
}

fn git_inspection_line_ending_config(root: &str) -> Result<Vec<(String, String)>, String> {
    const LINE_ENDING_CONFIG_PATTERN: &str = r"^core\.(autocrlf|eol|safecrlf)$";
    let out = git_metadata_output(
        root,
        &[
            "config",
            "--includes",
            "--null",
            "--get-regexp",
            LINE_ENDING_CONFIG_PATTERN,
        ],
    )?;
    if !out.status.success() {
        if out.status.code() == Some(1) {
            return Ok(Vec::new());
        }
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let mut values = HashMap::new();
    for record in out
        .stdout
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
    {
        let separator = record
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or_else(|| "git config query returned malformed output".to_string())?;
        let key = std::str::from_utf8(&record[..separator])
            .map_err(|_| "git config query returned invalid UTF-8 keys".to_string())?
            .to_ascii_lowercase();
        let value = std::str::from_utf8(&record[separator + 1..])
            .map_err(|_| format!("git config {key} returned invalid UTF-8"))?;
        values.insert(key.clone(), normalize_git_line_ending_config(&key, value)?);
    }
    Ok(values.into_iter().collect())
}

fn git_inspection_config_is_multi_valued(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    key.starts_with("remote.") && (key.ends_with(".url") || key.ends_with(".fetch"))
}

fn git_inspection_repository_config(root: &str) -> Result<Vec<(String, String)>, String> {
    const SAFE_CONFIG_PATTERN: &str = r"^(core\.(repositoryformatversion|filemode|ignorecase|symlinks|precomposeunicode)|extensions\.(objectformat|refstorage)|branch\..*\.(remote|merge)|remote\..*\.(url|fetch))$";
    let mut scalar_values = HashMap::new();
    let mut multi_values = Vec::new();
    let mut scopes = vec!["--local"];
    if git_worktree_config_enabled(root)? {
        scopes.push("--worktree");
    }
    for scope in scopes {
        let out = git_metadata_output(
            root,
            &[
                "config",
                scope,
                "--includes",
                "--null",
                "--get-regexp",
                SAFE_CONFIG_PATTERN,
            ],
        )?;
        if !out.status.success() {
            if out.status.code() == Some(1) {
                continue;
            }
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        for record in out
            .stdout
            .split(|byte| *byte == 0)
            .filter(|record| !record.is_empty())
        {
            let separator = record
                .iter()
                .position(|byte| *byte == b'\n')
                .ok_or_else(|| "git config query returned malformed output".to_string())?;
            let key = std::str::from_utf8(&record[..separator])
                .map_err(|_| "git config query returned invalid UTF-8 keys".to_string())?
                .to_string();
            let value = std::str::from_utf8(&record[separator + 1..])
                .map_err(|_| format!("git config {key} returned invalid UTF-8"))?
                .to_string();
            if git_inspection_config_is_multi_valued(&key) {
                multi_values.push((key, value));
            } else {
                scalar_values.insert(key, value);
            }
        }
    }
    // Preserve only validated, non-executable EOL conversion semantics from
    // the complete effective config. safecrlf travels with autocrlf/eol
    // because it governs diagnostics for the same irreversible conversions.
    // Encoding conversion policy remains outside this deliberately narrow
    // contract.
    for (key, value) in git_inspection_line_ending_config(root)? {
        scalar_values.insert(key, value);
    }
    let mut values = scalar_values.into_iter().collect::<Vec<_>>();
    values.extend(multi_values);
    Ok(values)
}

struct GitInspectionRepository {
    git_dir: tempfile::TempDir,
    work_tree: Option<PathBuf>,
    index: Option<PathBuf>,
    attribute_source: Option<String>,
    config: Vec<(String, String)>,
}

impl GitInspectionRepository {
    fn snapshot(
        root: &str,
        head_override: Option<&str>,
        config: Vec<(String, String)>,
    ) -> Result<Self, String> {
        Self::snapshot_with_handoff_hook(root, head_override, config, &mut || {})
    }

    fn snapshot_with_handoff_hook<F>(
        root: &str,
        head_override: Option<&str>,
        config: Vec<(String, String)>,
        before_git_spawn: &mut F,
    ) -> Result<Self, String>
    where
        F: FnMut(),
    {
        let (work_tree, actual_git_dir) = git_repository_paths(Path::new(root))?;
        // Pin the Git directory's identity with a no-follow handle at the
        // point it is resolved, and thread that handle through every read
        // this snapshot takes from inside it (commondir, HEAD), rather than
        // re-deriving and trusting plain paths a second time. This closes
        // the same TOCTOU window `git_dir_for_worktree` already defends
        // against for the `.git` marker: a hostile repository swapping its
        // Git directory, or a file inside it, for a symlink between
        // resolution and these reads must not redirect them.
        let git_dir_handle = GitMetadataDirectory::open(&actual_git_dir, "Git directory")?;
        let common_dir = git_common_dir_pinned(&git_dir_handle, &actual_git_dir)?;
        let common_dir_handle = GitMetadataDirectory::open(&common_dir, "Git common directory")?;
        let common_objects_handle = common_dir_handle
            .open_directory("objects", "Git objects directory")
            .map_err(|error| error.into_message("Git objects directory"))?;
        let ref_storage = config
            .iter()
            .find_map(|(key, value)| (key == "extensions.refstorage").then_some(value.as_str()))
            .unwrap_or("files");
        let detected_format = if ref_storage == "reftable" {
            run_git_metadata(root, &["rev-parse", "--show-ref-format"])
        } else {
            Ok(String::new())
        };
        validate_git_ref_storage(ref_storage, detected_format)?;
        let object_format = config
            .iter()
            .find_map(|(key, value)| (key == "extensions.objectformat").then_some(value));
        if object_format.is_some_and(|value| !matches!(value.as_str(), "sha1" | "sha256")) {
            return Err("unsupported Git object format".to_string());
        }
        let refs = if ref_storage == "files" {
            snapshot_git_refs(&common_dir_handle, object_format.map(String::as_str))?
        } else {
            HashMap::new()
        };
        let head_label = "Git HEAD";
        let actual_head = String::from_utf8(
            git_dir_handle
                .read_file("HEAD", head_label, MAX_GIT_HEAD_BYTES)
                .map_err(|error| error.into_message(head_label))?,
        )
        .map_err(|_| format!("{head_label} is not valid UTF-8"))?;
        git_dir_handle.validate("Git directory")?;
        let expected_head = head_override
            .filter(|head| {
                !head.is_empty() && !is_null_git_oid(head, object_format.map(String::as_str))
            })
            .map(str::to_string);
        let mut attribute_source = match (
            expected_head.as_deref(),
            snapshotted_git_attribute_source(
                &actual_head,
                &refs,
                object_format.map(String::as_str),
            ),
        ) {
            (Some(expected), Some(actual)) if expected == actual => Some(expected.to_string()),
            (_, actual) => actual,
        };

        let git_dir = tempfile::Builder::new()
            .prefix("psyche-git-inspection-")
            .tempdir()
            .map_err(|e| format!("create isolated Git inspection directory: {e}"))?;
        std::fs::create_dir_all(git_dir.path().join("objects"))
            .map_err(|e| format!("create isolated Git object directory: {e}"))?;
        std::fs::create_dir_all(git_dir.path().join("objects/info"))
            .map_err(|e| format!("create isolated Git object info directory: {e}"))?;
        let index = work_tree.as_ref().map(|_| git_dir.path().join("index"));
        if work_tree.is_some() {
            snapshot_git_index(&git_dir_handle, git_dir.path())?;
        }
        std::fs::create_dir_all(git_dir.path().join("refs"))
            .map_err(|e| format!("create isolated Git refs directory: {e}"))?;
        let repository_format_version = config
            .iter()
            .find_map(|(key, value)| (key == "core.repositoryformatversion").then_some(value))
            .map(String::as_str)
            .unwrap_or("0");
        if !matches!(repository_format_version, "0" | "1") {
            return Err("unsupported Git repository format version".to_string());
        }
        let mut isolated_config = format!(
            "[core]\n\trepositoryformatversion = {repository_format_version}\n\tbare = {}\n\tfsmonitor = false\n",
            if work_tree.is_some() { "false" } else { "true" }
        );
        if let Some(object_format) = object_format {
            isolated_config.push_str(&format!("[extensions]\n\tobjectformat = {object_format}\n"));
        }
        if ref_storage == "reftable" {
            isolated_config.push_str("[extensions]\n\trefStorage = reftable\n");
        }
        std::fs::write(git_dir.path().join("config"), isolated_config)
            .map_err(|e| format!("write isolated Git config: {e}"))?;
        std::fs::write(git_dir.path().join("empty-config"), "")
            .map_err(|e| format!("write isolated empty Git config: {e}"))?;
        snapshot_trusted_git_info(&common_dir_handle, git_dir.path())?;
        std::fs::write(git_dir.path().join("HEAD"), actual_head)
            .map_err(|e| format!("write isolated Git HEAD: {e}"))?;
        snapshot_git_shallow(
            &common_dir_handle,
            git_dir.path(),
            object_format.map(String::as_str),
        )?;
        snapshot_git_objects(&common_objects_handle, git_dir.path())?;
        if ref_storage == "reftable" {
            snapshot_git_reftable(
                &common_dir.join("reftable"),
                &git_dir.path().join("reftable"),
            )?;
        } else {
            let mut packed_refs = Vec::new();
            for (name, value) in refs {
                match value {
                    GitRefValue::Direct(oid) => packed_refs.push((name, oid)),
                    GitRefValue::Symbolic(target) => {
                        let destination = git_dir.path().join(&name);
                        if let Some(parent) = destination.parent() {
                            std::fs::create_dir_all(parent)
                                .map_err(|e| format!("create isolated Git ref directory: {e}"))?;
                        }
                        std::fs::write(destination, format!("ref: {target}\n"))
                            .map_err(|e| format!("snapshot symbolic Git ref {name}: {e}"))?;
                    }
                }
            }
            packed_refs.sort_by(|left, right| left.0.cmp(&right.0));
            std::fs::write(
                git_dir.path().join("packed-refs"),
                format!(
                    "# pack-refs with: fully-peeled sorted\n{}",
                    packed_refs
                        .into_iter()
                        .map(|(name, oid)| format!("{oid} {name}\n"))
                        .collect::<String>()
                ),
            )
            .map_err(|e| format!("snapshot Git refs: {e}"))?;
        }
        if attribute_source.is_none() {
            attribute_source = resolve_isolated_git_attribute_source_with_hook(
                root,
                git_dir.path(),
                before_git_spawn,
            )?;
        }
        if attribute_source.is_none() {
            attribute_source = Some(create_empty_git_attribute_source_with_hook(
                root,
                git_dir.path(),
                before_git_spawn,
            )?);
        }

        Ok(Self {
            git_dir,
            work_tree,
            index,
            attribute_source,
            config,
        })
    }

    fn prepare_subprocess_handoff(&self) -> Result<GitAlternatesHandoff, String> {
        Ok(GitAlternatesHandoff {})
    }
}

struct GitInspectionPolicy {
    filter_drivers: Vec<GitFilterDriverOverride>,
}

impl GitInspectionPolicy {
    fn new(root: &str) -> Result<Self, String> {
        Ok(Self {
            // Inspection replays only trusted system/global filter commands.
            // Repository-local/worktree config is snapshotted separately and
            // never gets to shadow those inherited filter fallbacks by name.
            filter_drivers: git_trusted_filter_driver_overrides(root)?,
        })
    }
}

struct GitInspection<'a> {
    root: &'a str,
    policy: Arc<GitInspectionPolicy>,
    repository: GitInspectionRepository,
}

impl<'a> GitInspection<'a> {
    fn new(root: &'a str) -> Result<Self, String> {
        let config = git_inspection_repository_config(root)?;
        Self::with_policy_and_snapshot(
            root,
            Arc::new(GitInspectionPolicy::new(root)?),
            None,
            config,
        )
    }

    fn with_policy(
        root: &'a str,
        policy: Arc<GitInspectionPolicy>,
        head: Option<&str>,
    ) -> Result<Self, String> {
        let config = git_inspection_repository_config(root)?;
        Self::with_policy_and_snapshot(root, policy, head, config)
    }

    fn with_policy_and_snapshot(
        root: &'a str,
        policy: Arc<GitInspectionPolicy>,
        head: Option<&str>,
        config: Vec<(String, String)>,
    ) -> Result<Self, String> {
        Ok(Self {
            root,
            policy,
            repository: GitInspectionRepository::snapshot(root, head, config)?,
        })
    }

    fn git_command_with_config(&self, extra_config: &[(String, String)]) -> std::process::Command {
        let mut command = git_command(self.root);
        command
            .env("GIT_DIR", self.repository.git_dir.path())
            .env(
                "GIT_OBJECT_DIRECTORY",
                self.repository.git_dir.path().join("objects"),
            )
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_SYSTEM",
                self.repository.git_dir.path().join("empty-config"),
            )
            .env(
                "GIT_CONFIG_GLOBAL",
                self.repository.git_dir.path().join("empty-config"),
            )
            .env_remove("GIT_CONFIG_NOSYSTEM");
        if let Some(work_tree) = &self.repository.work_tree {
            command.env("GIT_WORK_TREE", git_subprocess_root(work_tree).as_ref());
        } else {
            command.env_remove("GIT_WORK_TREE");
        }
        if let Some(index) = &self.repository.index {
            command.env("GIT_INDEX_FILE", git_subprocess_root(index).as_ref());
        } else {
            command.env_remove("GIT_INDEX_FILE");
        }
        // Preserve gitlink commit/index reporting without launching Git inside
        // populated submodules, whose repository config is not isolated here.
        command.arg("-c").arg("diff.ignoreSubmodules=dirty");
        if let Some(source) = &self.repository.attribute_source {
            command.env("GIT_ATTR_SOURCE", source);
        } else {
            command.env_remove("GIT_ATTR_SOURCE");
        }
        for (key, value) in &self.repository.config {
            command.arg("-c").arg(format!("{key}={value}"));
        }
        for (key, value) in extra_config {
            command.arg("-c").arg(format!("{key}={value}"));
        }
        for driver in &self.policy.filter_drivers {
            let has_trusted_command = driver.clean.is_some() || driver.process.is_some();
            let required = if has_trusted_command && driver.required.unwrap_or(false) {
                "true"
            } else {
                "false"
            };
            if let Some(clean) = &driver.clean {
                command
                    .arg("-c")
                    .arg(format!("filter.{}.clean={clean}", driver.driver));
            }
            if let Some(process) = &driver.process {
                command
                    .arg("-c")
                    .arg(format!("filter.{}.process={process}", driver.driver));
            }
            command
                .arg("-c")
                .arg(format!("filter.{}.required={required}", driver.driver));
        }
        command
    }

    fn execute(&self, args: &[&str]) -> Result<String, String> {
        self.execute_with_config(args, &[])
    }

    fn execute_with_config(
        &self,
        args: &[&str],
        extra_config: &[(String, String)],
    ) -> Result<String, String> {
        let mut command = self.git_command_with_config(extra_config);
        let _alternates_handoff = self.repository.prepare_subprocess_handoff()?;
        let out = command
            .args(args)
            .output()
            .map_err(|e| format!("git: {}", e))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                format!("git {:?} failed", args)
            } else {
                err
            });
        }
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    }

    fn config_value(&self, key: &str) -> Option<&str> {
        self.repository
            .config
            .iter()
            .find_map(|(candidate, value)| (candidate == key).then_some(value.as_str()))
    }

    fn first_non_empty_config_value_after_last_empty_reset(&self, key: &str) -> Option<&str> {
        let last_reset = self
            .repository
            .config
            .iter()
            .rposition(|(candidate, value)| candidate == key && value.is_empty());
        let Some(last_reset) = last_reset else {
            return self.config_value(key).filter(|value| !value.is_empty());
        };
        self.repository.config[last_reset + 1..]
            .iter()
            .find_map(|(candidate, value)| {
                (candidate == key && !value.is_empty()).then_some(value.as_str())
            })
    }
}

fn run_git(root: &str, args: &[&str]) -> Result<String, String> {
    GitInspection::new(root)?.execute(args)
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct GitWorktree {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub detached: bool,
    pub bare: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    pub prune_reason: Option<String>,
    pub dirty: bool,
    pub missing: bool,
}

fn parse_git_worktrees(raw: &str) -> Vec<GitWorktree> {
    raw.split("\n\n")
        .filter_map(|block| {
            let mut worktree = GitWorktree {
                path: String::new(),
                head: String::new(),
                branch: None,
                is_main: false,
                detached: false,
                bare: false,
                locked: false,
                lock_reason: None,
                prunable: false,
                prune_reason: None,
                dirty: false,
                missing: false,
            };
            for line in block.lines() {
                let (key, value) = line.split_once(' ').unwrap_or((line, ""));
                match key {
                    "worktree" => worktree.path = value.to_string(),
                    "HEAD" => worktree.head = value.to_string(),
                    "branch" => {
                        worktree.branch = Some(
                            value
                                .strip_prefix("refs/heads/")
                                .unwrap_or(value)
                                .to_string(),
                        )
                    }
                    "detached" => worktree.detached = true,
                    "bare" => worktree.bare = true,
                    "locked" => {
                        worktree.locked = true;
                        if !value.is_empty() {
                            worktree.lock_reason = Some(value.to_string());
                        }
                    }
                    "prunable" => {
                        worktree.prunable = true;
                        worktree.missing = true;
                        if !value.is_empty() {
                            worktree.prune_reason = Some(value.to_string());
                        }
                    }
                    _ => {}
                }
            }
            (!worktree.path.is_empty()).then_some(worktree)
        })
        .enumerate()
        .map(|(index, mut worktree)| {
            worktree.is_main = index == 0;
            worktree
        })
        .collect()
}

/// The worktree list alone, without the status check per worktree that sets
/// `dirty`. Placing restored panes needs only the paths, and on a repository
/// with many worktrees the checks take seconds, so the desktop asks for them
/// in a second call that restore does not wait on (#649). `missing` here means
/// the worktree's directory is gone, which is what the full check reports most
/// often; a worktree whose status check fails for another reason shows as
/// present until the full list replaces this one.
pub(crate) fn git_worktree_list(root: String) -> Result<Vec<GitWorktree>, String> {
    let root = canonical_project_root(&root)?.to_string_lossy().to_string();
    let raw = run_git_metadata(&root, &["worktree", "list", "--porcelain"])?;
    let mut worktrees = parse_git_worktrees(&raw);
    for worktree in worktrees
        .iter_mut()
        .filter(|worktree| !worktree.prunable && !worktree.bare)
    {
        worktree.missing = !Path::new(&worktree.path).is_dir();
    }
    Ok(worktrees)
}

pub(crate) fn git_worktrees(root: String) -> Result<Vec<GitWorktree>, String> {
    let root = canonical_project_root(&root)?.to_string_lossy().to_string();
    let policy = Arc::new(GitInspectionPolicy::new(&root)?);
    let raw = run_git_metadata(&root, &["worktree", "list", "--porcelain"])?;
    let mut worktrees = parse_git_worktrees(&raw);
    // Each check snapshots its own worktree into its own temporary directory,
    // so the checks are independent; one at a time they took minutes on a
    // repository with fifty worktrees.
    let statuses = map_bounded(&worktrees, WORKTREE_STATUS_WORKERS, |worktree| {
        if worktree.prunable || worktree.bare {
            return None;
        }
        let _slot = WORKTREE_STATUS_SLOTS.acquire();
        Some(
            GitInspection::with_policy(&worktree.path, Arc::clone(&policy), Some(&worktree.head))
                .and_then(|inspection| {
                    inspection.execute(&["status", "--porcelain=v1", "--untracked-files=normal"])
                }),
        )
    });
    for (worktree, status) in worktrees.iter_mut().zip(statuses) {
        match status {
            Some(None) => {}
            Some(Some(Ok(status))) => worktree.dirty = !status.trim().is_empty(),
            // An error, or (in a debug build) a check that panicked.
            Some(Some(Err(_))) | None => worktree.missing = true,
        }
    }
    Ok(worktrees)
}

/// At most this many worktree status checks run at once across the whole app.
/// Each copies its worktree's Git metadata into a temporary directory and runs
/// its own `git` process, and a restore lists up to ten projects at the same
/// time, so the cap is shared by every caller rather than given to each.
const WORKTREE_STATUS_WORKERS: usize = 6;

static WORKTREE_STATUS_SLOTS: Lazy<Slots> = Lazy::new(|| Slots::new(WORKTREE_STATUS_WORKERS));

/// A counting semaphore: `acquire` waits until fewer than `limit` holders.
struct Slots {
    used: Mutex<usize>,
    freed: Condvar,
    limit: usize,
}

struct SlotGuard<'a>(&'a Slots);

impl Slots {
    fn new(limit: usize) -> Self {
        Self {
            used: Mutex::new(0),
            freed: Condvar::new(),
            limit: limit.max(1),
        }
    }

    fn acquire(&self) -> SlotGuard<'_> {
        let mut used = self.used.lock();
        while *used >= self.limit {
            self.freed.wait(&mut used);
        }
        *used += 1;
        SlotGuard(self)
    }
}

impl Drop for SlotGuard<'_> {
    fn drop(&mut self) {
        *self.0.used.lock() -= 1;
        self.0.freed.notify_one();
    }
}

/// Runs `inspect` over `items` on the calling thread plus up to `workers - 1`
/// scoped threads, and returns the results in input order.
///
/// The calling thread always takes part, so the work finishes even if the OS
/// refuses every extra thread. A result is `None` only if `inspect` panicked
/// on that item, which a debug or test build survives; a release build aborts
/// on any panic (`panic = "abort"`), so there it never happens.
fn map_bounded<T: Sync, R: Send>(
    items: &[T],
    workers: usize,
    inspect: impl Fn(&T) -> R + Sync,
) -> Vec<Option<R>> {
    struct WorkerOutput<R> {
        done: Vec<(usize, Option<R>)>,
        #[cfg(test)]
        report: test_git_threads::Report,
    }

    let next = std::sync::atomic::AtomicUsize::new(0);
    let work = || {
        let mut done = Vec::new();
        loop {
            let index = next.fetch_add(1, Ordering::Relaxed);
            let Some(item) = items.get(index) else { break };
            let result =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| inspect(item))).ok();
            done.push((index, result));
        }
        done
    };
    #[cfg(test)]
    let context = test_git_threads::Context::capture();
    let mut results: Vec<Option<R>> = std::iter::repeat_with(|| None).take(items.len()).collect();
    std::thread::scope(|scope| {
        let extra = workers.clamp(1, items.len().max(1)) - 1;
        let handles: Vec<_> = (0..extra)
            .filter_map(|_| {
                std::thread::Builder::new()
                    .name("git-worktree-status".into())
                    .spawn_scoped(scope, || {
                        #[cfg(test)]
                        context.enter();
                        WorkerOutput {
                            done: work(),
                            #[cfg(test)]
                            report: test_git_threads::Report::take(),
                        }
                    })
                    .ok()
            })
            .collect();
        let mut finished = work();
        for handle in handles {
            if let Ok(output) = handle.join() {
                #[cfg(test)]
                output.report.merge();
                finished.extend(output.done);
            }
        }
        for (index, result) in finished {
            results[index] = result;
        }
    });
    results
}

/// Test builds route Git through thread-locals: environment overrides going in,
/// and command counts and config queries coming out. A worker thread takes the
/// caller's overrides and hands its counts back, so the parallel path runs
/// under the same isolation and is counted like the sequential one.
#[cfg(test)]
mod test_git_threads {
    use super::{
        OsString, TEST_GIT_COMMAND_COUNT, TEST_GIT_ENV_OVERRIDES, TEST_GIT_FILTER_SCOPE_QUERIES,
        TEST_GIT_METADATA_READ_LIMITS,
    };

    pub(super) struct Context {
        overrides: Vec<(OsString, Option<OsString>)>,
    }

    impl Context {
        pub(super) fn capture() -> Self {
            Self {
                overrides: TEST_GIT_ENV_OVERRIDES.with(|slot| slot.borrow().clone()),
            }
        }

        pub(super) fn enter(&self) {
            TEST_GIT_ENV_OVERRIDES.with(|slot| *slot.borrow_mut() = self.overrides.clone());
        }
    }

    pub(super) struct Report {
        commands: usize,
        filter_scope_queries: Vec<String>,
        metadata_read_limits: Vec<u64>,
    }

    impl Report {
        pub(super) fn take() -> Self {
            Self {
                commands: TEST_GIT_COMMAND_COUNT
                    .with(|count| std::mem::take(&mut *count.borrow_mut())),
                filter_scope_queries: TEST_GIT_FILTER_SCOPE_QUERIES
                    .with(|queries| std::mem::take(&mut *queries.borrow_mut())),
                metadata_read_limits: TEST_GIT_METADATA_READ_LIMITS
                    .with(|limits| std::mem::take(&mut *limits.borrow_mut())),
            }
        }

        pub(super) fn merge(self) {
            TEST_GIT_COMMAND_COUNT.with(|count| *count.borrow_mut() += self.commands);
            TEST_GIT_FILTER_SCOPE_QUERIES
                .with(|queries| queries.borrow_mut().extend(self.filter_scope_queries));
            TEST_GIT_METADATA_READ_LIMITS
                .with(|limits| limits.borrow_mut().extend(self.metadata_read_limits));
        }
    }
}

/// The Git commands the desktop registers. A synchronous Tauri command runs on
/// the main thread, so while it works the window cannot draw or take input:
/// `git_worktrees` checks every worktree in turn and held the window for
/// minutes on a repository with fifty of them. These run the same blocking
/// bodies above on a worker thread instead, and the tests call those bodies
/// directly.
pub(crate) mod commands {
    use super::{GitCommit, GitDiffResult, GitStatus, GitWorktree};

    async fn off_main_thread<T: Send + 'static>(
        work: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        tauri::async_runtime::spawn_blocking(work)
            .await
            .map_err(|error| format!("git command stopped: {error}"))?
    }

    /// `status: false` returns the list without the dirty checks; see
    /// `git_worktree_list`. Leaving it out keeps the full list.
    #[tauri::command]
    pub(crate) async fn git_worktrees(
        root: String,
        status: Option<bool>,
    ) -> Result<Vec<GitWorktree>, String> {
        if status == Some(false) {
            off_main_thread(move || super::git_worktree_list(root)).await
        } else {
            off_main_thread(move || super::git_worktrees(root)).await
        }
    }

    #[tauri::command]
    pub(crate) async fn git_status(root: String) -> Result<GitStatus, String> {
        off_main_thread(move || super::git_status(root)).await
    }

    #[tauri::command]
    pub(crate) async fn git_diff(
        root: String,
        path: Option<String>,
        staged: Option<bool>,
        context: Option<u32>,
    ) -> Result<GitDiffResult, String> {
        off_main_thread(move || super::git_diff(root, path, staged, context)).await
    }

    #[tauri::command]
    pub(crate) async fn git_log(
        root: String,
        limit: Option<u32>,
    ) -> Result<Vec<GitCommit>, String> {
        off_main_thread(move || super::git_log(root, limit)).await
    }
}

/// git@github.com:owner/repo.git and https://github.com/owner/repo.git both
/// normalise to a browsable https URL.
fn remote_to_web_url(remote: &str) -> Option<String> {
    let r = remote.trim().trim_end_matches(".git");
    if let Some(rest) = r.strip_prefix("git@") {
        let mut parts = rest.splitn(2, ':');
        let host = parts.next()?;
        let path = parts.next()?;
        return Some(format!("https://{}/{}", host, path));
    }
    if r.starts_with("https://") || r.starts_with("http://") {
        return Some(r.to_string());
    }
    if let Some(rest) = r.strip_prefix("ssh://git@") {
        return Some(format!("https://{}", rest));
    }
    None
}

#[derive(Debug, Serialize, Clone)]
pub struct GitFileEntry {
    pub path: String,
    /// Two-character porcelain code, e.g. " M", "A ", "??".
    pub code: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitFileEntry>,
    pub remote_url: Option<String>,
    pub web_url: Option<String>,
}

pub(crate) fn git_status(root: String) -> Result<GitStatus, String> {
    let root = canonical_project_root(&root)?.to_string_lossy().to_string();
    let inside =
        run_git_metadata(&root, &["rev-parse", "--is-inside-work-tree"]).unwrap_or_default();
    if inside.trim() != "true" {
        return Ok(GitStatus {
            is_repo: false,
            branch: None,
            upstream: None,
            ahead: 0,
            behind: 0,
            files: Vec::new(),
            remote_url: None,
            web_url: None,
        });
    }
    let trusted_url_rewrites = git_trusted_url_rewrite_config(&root)?;
    let inspection = GitInspection::new(&root)?;

    let prefix = inspection
        .execute(&["rev-parse", "--show-prefix"])?
        .trim()
        .to_string();
    let raw = inspection.execute(&[
        "status",
        "--porcelain",
        "-b",
        "--untracked-files=all",
        "--",
        ".",
    ])?;
    let mut branch = None;
    let mut upstream = None;
    let (mut ahead, mut behind) = (0u32, 0u32);
    let mut files = Vec::new();

    for line in raw.lines() {
        if let Some(head) = line.strip_prefix("## ") {
            // "main...origin/main [ahead 1, behind 2]" | "No commits yet on main"
            let (refs, track) = match head.find(" [") {
                Some(i) => (&head[..i], &head[i..]),
                None => (head, ""),
            };
            let mut it = refs.splitn(2, "...");
            branch = it
                .next()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            upstream = it.next().map(|s| s.trim().to_string());
            for (key, slot) in [("ahead ", &mut ahead), ("behind ", &mut behind)] {
                if let Some(i) = track.find(key) {
                    let tail = &track[i + key.len()..];
                    let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
                    *slot = digits.parse().unwrap_or(0);
                }
            }
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let code = line[..2].to_string();
        // Renames read "R  old -> new"; the new path is what the user cares about.
        let rest = &line[3..];
        let repo_path = match rest.split(" -> ").last() {
            Some(p) => p.to_string(),
            None => rest.to_string(),
        };
        let path = if prefix.is_empty() {
            repo_path
        } else {
            let Some(relative) = repo_path.strip_prefix(&prefix) else {
                continue;
            };
            relative.to_string()
        };
        let index = code.chars().next().unwrap_or(' ');
        let worktree = code.chars().nth(1).unwrap_or(' ');
        files.push(GitFileEntry {
            path,
            untracked: code == "??",
            staged: index != ' ' && index != '?',
            unstaged: worktree != ' ' && worktree != '?',
            code,
        });
    }

    let remote_url = inspection
        .first_non_empty_config_value_after_last_empty_reset("remote.origin.url")
        .map(|_| {
            // `git remote get-url` ignores command-scope `-c remote.*` values,
            // but `ls-remote --get-url` resolves the same fetch URL without
            // consulting live repository config.
            inspection
                .execute_with_config(&["ls-remote", "--get-url", "origin"], &trusted_url_rewrites)
        })
        .transpose()?
        .map(|url| url.trim().to_string())
        .filter(|url| !url.is_empty());
    let web_url = remote_url.as_deref().and_then(remote_to_web_url);

    Ok(GitStatus {
        is_repo: true,
        branch,
        upstream,
        ahead,
        behind,
        files,
        remote_url,
        web_url,
    })
}

const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Serialize, Clone)]
pub struct GitDiffResult {
    pub text: String,
    pub bytes: u64,
    pub lines: u64,
    pub truncated: bool,
}

fn bounded_diff(text: String) -> GitDiffResult {
    let bytes = text.len();
    let lines = text.lines().count() as u64;
    if bytes <= MAX_DIFF_BYTES {
        return GitDiffResult {
            text,
            bytes: bytes as u64,
            lines,
            truncated: false,
        };
    }

    let mut end = MAX_DIFF_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    GitDiffResult {
        text: text[..end].to_string(),
        bytes: bytes as u64,
        lines,
        truncated: true,
    }
}

/// Upper bound on `-U` context lines a caller may request.
const MAX_DIFF_CONTEXT: u32 = 2000;

pub(crate) fn git_diff(
    root: String,
    path: Option<String>,
    staged: Option<bool>,
    context: Option<u32>,
) -> Result<GitDiffResult, String> {
    let root = canonical_project_root(&root)?.to_string_lossy().to_string();
    let mut args: Vec<String> = vec![
        "--no-pager".into(),
        "diff".into(),
        "--no-color".into(),
        "--no-ext-diff".into(),
        "--no-textconv".into(),
        "--relative".into(),
    ];
    // Context lines, for expanding a hunk in place. Clamped rather than passed
    // through: the value reaches a subprocess argument, and an unbounded one
    // would let the caller ask git to render an arbitrarily large diff.
    if let Some(lines) = context {
        args.push(format!("-U{}", lines.min(MAX_DIFF_CONTEXT)));
    }
    if staged.unwrap_or(false) {
        args.push("--cached".into());
    }
    if let Some(p) = path.as_ref() {
        validate_git_relative_path(p)?;
        args.push("--".into());
        args.push(p.clone());
    } else {
        args.push("--".into());
        args.push(".".into());
    }
    let refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let out = run_git(&root, &refs)?;
    if !out.trim().is_empty() {
        return Ok(bounded_diff(out));
    }
    // An untracked file has no diff; show it as an all-additions block instead
    // of an empty pane.
    if let Some(p) = path {
        let full = resolve_project_path(&root, &p)?;
        if full.is_file() {
            if let Ok(text) = std::fs::read_to_string(&full) {
                let mut s = format!("--- /dev/null\n+++ b/{}\n", p);
                for line in text.lines() {
                    s.push('+');
                    s.push_str(line);
                    s.push('\n');
                }
                return Ok(bounded_diff(s));
            }
        }
    }
    Ok(bounded_diff(out))
}

#[derive(Debug, Serialize, Clone)]
pub struct GitCommit {
    pub hash: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    pub relative: String,
}

pub(crate) fn git_log(root: String, limit: Option<u32>) -> Result<Vec<GitCommit>, String> {
    let root = canonical_project_root(&root)?.to_string_lossy().to_string();
    let n = limit.unwrap_or(30).clamp(1, 200).to_string();
    let raw = run_git(
        &root,
        &[
            "--no-pager",
            "log",
            "-n",
            &n,
            "--pretty=format:%H\x1f%h\x1f%s\x1f%an\x1f%ar",
        ],
    )?;
    Ok(raw
        .lines()
        .filter_map(|line| {
            let mut f = line.split('\x1f');
            Some(GitCommit {
                hash: f.next()?.to_string(),
                short: f.next()?.to_string(),
                subject: f.next()?.to_string(),
                author: f.next()?.to_string(),
                relative: f.next().unwrap_or("").to_string(),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests;
