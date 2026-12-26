//! Getting a project onto this computer: opening a folder, giving a folder its
//! Git repository, and copying a repository from GitHub.
//!
//! Every project is a Git working copy, so a folder without one is not opened
//! until the person agrees to set Git up in it.
//!
//! The page never names a folder to write to or open on its own. It can only
//! act on what the person picked in a native dialog, which is held here for the
//! window document that asked: the folder waiting for Git, and the folder a
//! copy goes into. The page also never supplies an address to copy from. It
//! names an owner and a repository, and the GitHub address is built here.

use std::borrow::Cow;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;

use crate::{
    acceptance, canonical_project_root, ensure_trusted_project_caller, git_control, platform,
    NativeProjectAuthority, OPEN_DOCUMENT_REPLACED,
};

const CLONE_PROGRESS_EVENT: &str = "project:clone-progress";
const CLONE_STAGING_PREFIX: &str = ".psyche-clone-";
const MAX_GIT_MESSAGE_BYTES: usize = 8 * 1024;

#[cfg(target_os = "macos")]
const GIT_MISSING: &str = "Git isn't installed yet. Open Terminal, run xcode-select --install, \
     and try again when it finishes.";
#[cfg(not(target_os = "macos"))]
const GIT_MISSING: &str = "Git isn't installed yet. Install it from git-scm.com and try again.";

// ---- What the person picked ------------------------------------------------

#[derive(Clone)]
struct Picked {
    path: PathBuf,
    document: u64,
}

#[derive(Default)]
struct Picks {
    folder: Option<Picked>,
    location: Option<Picked>,
    clone: Option<Arc<CloneJob>>,
}

#[derive(Clone, Default)]
pub(crate) struct ProjectSources {
    picks: Arc<Mutex<Picks>>,
}

impl ProjectSources {
    /// Remember a picked folder that still needs Git.
    pub(crate) fn hold_folder(&self, path: PathBuf, document: u64) {
        self.picks.lock().folder = Some(Picked { path, document });
    }

    /// Use up the pick of this folder, so one pick sets up Git once.
    fn take_folder(&self, path: &Path, document: u64) -> bool {
        let mut picks = self.picks.lock();
        let held = picks
            .folder
            .as_ref()
            .is_some_and(|picked| picked.document == document && picked.path == path);
        if held {
            picks.folder = None;
        }
        held
    }

    fn hold_location(&self, path: PathBuf, document: u64) {
        self.picks.lock().location = Some(Picked { path, document });
    }

    fn location(&self, document: u64) -> Option<PathBuf> {
        self.picks
            .lock()
            .location
            .as_ref()
            .filter(|picked| picked.document == document)
            .map(|picked| picked.path.clone())
    }

    /// One copy runs at a time. A new one ends the last, which only a page that
    /// has since reloaded can have left behind.
    fn begin_clone(&self) -> Arc<CloneJob> {
        let job = Arc::new(CloneJob::default());
        let previous = self.picks.lock().clone.replace(job.clone());
        if let Some(previous) = previous {
            previous.cancel();
        }
        job
    }

    fn end_clone(&self, job: &Arc<CloneJob>) {
        let mut picks = self.picks.lock();
        if picks
            .clone
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, job))
        {
            picks.clone = None;
        }
    }

    fn cancel_clone(&self) {
        let job = self.picks.lock().clone.clone();
        if let Some(job) = job {
            job.cancel();
        }
    }
}

// ---- Running Git -----------------------------------------------------------

/// Git with nothing to ask and nothing inherited. Psyche has no terminal to
/// show a prompt in, so a question would wait for ever; and a repository named
/// in Psyche's own environment must never be the one these commands act on.
fn git() -> Command {
    let mut command = Command::new("git");
    command
        .env("PATH", platform::augmented_path())
        .env("LC_ALL", "C")
        .env("LANGUAGE", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .stdin(Stdio::null());
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_PREFIX",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
    ] {
        command.env_remove(name);
    }
    // Tests must not depend on the Git settings of whoever runs them.
    #[cfg(test)]
    command
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1");
    command
}

fn git_in(root: &Path) -> Command {
    let mut command = git();
    command.current_dir(git_control::git_subprocess_root(root).as_ref());
    command
}

fn start_failure(error: std::io::Error) -> String {
    if error.kind() == ErrorKind::NotFound {
        GIT_MISSING.to_string()
    } else {
        format!("Git couldn't start: {error}")
    }
}

/// macOS ships a `git` that only explains the developer tools are missing.
fn developer_tools_missing(stderr: &str) -> bool {
    stderr.contains("xcrun: error") || stderr.contains("no developer tools were found")
}

fn run(command: &mut Command) -> Result<Output, String> {
    let output = command.output().map_err(start_failure)?;
    if !output.status.success() && developer_tools_missing(&String::from_utf8_lossy(&output.stderr))
    {
        return Err(GIT_MISSING.to_string());
    }
    Ok(output)
}

/// The line of Git's output that says what went wrong, without any sign-in an
/// address in it may carry.
fn git_reason(stderr: &str) -> String {
    let line = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .find(|line| line.starts_with("fatal:") || line.starts_with("error:"))
        .or_else(|| stderr.lines().map(str::trim).rfind(|line| !line.is_empty()))
        .unwrap_or("it gave no reason");
    let line = line
        .trim_start_matches("fatal:")
        .trim_start_matches("error:")
        .trim();
    line.split(' ')
        .map(hide_sign_in)
        .collect::<Vec<_>>()
        .join(" ")
}

fn hide_sign_in(word: &str) -> Cow<'_, str> {
    let Some((scheme, rest)) = word.split_once("://") else {
        return Cow::Borrowed(word);
    };
    let authority = rest.split('/').next().unwrap_or(rest);
    match authority.rfind('@') {
        Some(at) => Cow::Owned(format!("{scheme}://{}", &rest[at + 1..])),
        None => Cow::Borrowed(word),
    }
}

// ---- Folders ---------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FolderGit {
    Ready,
    /// `holds_projects` marks a folder other projects live in, which is usually
    /// one level above the folder the person meant.
    Missing {
        holds_projects: bool,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectSelection {
    root: String,
    needs_git: bool,
    holds_projects: bool,
}

impl ProjectSelection {
    pub(crate) fn opened(root: String) -> Self {
        Self {
            root,
            needs_git: false,
            holds_projects: false,
        }
    }

    pub(crate) fn needs_git(root: &Path, holds_projects: bool) -> Self {
        Self {
            root: root.to_string_lossy().into_owned(),
            needs_git: true,
            holds_projects,
        }
    }
}

pub(crate) fn folder_git(root: &Path) -> Result<FolderGit, String> {
    let home = platform::home_directory().and_then(|home| Path::new(&home).canonicalize().ok());
    folder_git_with_home(root, home.as_deref())
}

fn folder_git_with_home(root: &Path, home: Option<&Path>) -> Result<FolderGit, String> {
    let output = run(git_in(root).args(["rev-parse", "--is-inside-work-tree"]))?;
    if output.status.success() {
        return if String::from_utf8_lossy(&output.stdout).trim() == "true" {
            Ok(FolderGit::Ready)
        } else {
            Err("This folder holds Git's own data. Choose the project folder instead.".to_string())
        };
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if stderr.contains("dubious ownership") {
        return Err(
            "This folder belongs to another user on this computer, so Git won't open it."
                .to_string(),
        );
    }
    if !stderr.contains("not a git repository") {
        return Err(format!(
            "Git couldn't read this folder: {}",
            git_reason(&stderr)
        ));
    }
    // Git is here but unusable. Setting it up again could hide that history.
    if std::fs::symlink_metadata(root.join(".git")).is_ok() {
        return Err(
            "This folder's Git data is damaged or incomplete, so it can't be opened.".to_string(),
        );
    }
    // A repository here would take in everything the person owns.
    if home.is_some_and(|home| home.starts_with(root)) || root.parent().is_none() {
        return Err("Choose a folder for the project, not your whole home folder.".to_string());
    }
    Ok(FolderGit::Missing {
        holds_projects: holds_projects(root),
    })
}

fn holds_projects(root: &Path) -> bool {
    std::fs::read_dir(root).is_ok_and(|entries| {
        entries
            .flatten()
            .take(500)
            .any(|entry| entry.path().join(".git").exists())
    })
}

/// Give a folder its repository. Nothing in the folder is changed or committed.
fn set_up_git(root: &Path) -> Result<(), String> {
    if folder_git(root)? == FolderGit::Ready {
        return Ok(());
    }
    let mut command = git_in(root);
    let branch_configured = run(git_in(root).args(["config", "--get", "init.defaultBranch"]))?
        .status
        .success();
    if !branch_configured {
        command.args(["-c", "init.defaultBranch=main"]);
    }
    let output = run(command.args(["init", "--quiet"]))?;
    if !output.status.success() {
        return Err(format!(
            "Git couldn't be set up in this folder: {}",
            git_reason(&String::from_utf8_lossy(&output.stderr))
        ));
    }
    match folder_git(root)? {
        FolderGit::Ready => Ok(()),
        FolderGit::Missing { .. } => Err("Git couldn't be set up in this folder.".to_string()),
    }
}

// ---- Copying from GitHub ---------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
struct Repository {
    owner: String,
    name: String,
}

impl Repository {
    fn new(owner: &str, name: &str) -> Option<Self> {
        let owner_is_valid = (1..=39).contains(&owner.len())
            && !owner.starts_with('-')
            && owner
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
        let name_is_valid = (1..=100).contains(&name.len())
            && name != "."
            && name != ".."
            && !name.to_ascii_lowercase().ends_with(".git")
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte));
        (owner_is_valid && name_is_valid).then(|| Self {
            owner: owner.to_string(),
            name: name.to_string(),
        })
    }

    fn from_remote(url: &str) -> Option<Self> {
        let path = [
            "https://github.com/",
            "ssh://git@github.com/",
            "git@github.com:",
        ]
        .iter()
        .find_map(|prefix| url.strip_prefix(prefix))?;
        let path = path.trim_end_matches('/');
        let (owner, name) = path.strip_suffix(".git").unwrap_or(path).split_once('/')?;
        Self::new(owner, name)
    }

    fn is(&self, other: &Self) -> bool {
        self.owner.eq_ignore_ascii_case(&other.owner) && self.name.eq_ignore_ascii_case(&other.name)
    }

    /// The address that matches the link comes first. The other one is tried
    /// when GitHub turns the first away, because people sign in to Git in one
    /// way or the other and rarely know which.
    fn addresses(&self, ssh_first: bool) -> Vec<String> {
        let https = format!("https://github.com/{}/{}.git", self.owner, self.name);
        let ssh = format!("git@github.com:{}/{}.git", self.owner, self.name);
        if ssh_first {
            vec![ssh, https]
        } else {
            vec![https, ssh]
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum CloneFailure {
    Cancelled,
    Access,
    Network,
    Space,
    Location,
    NameTaken,
    Other(String),
}

impl CloneFailure {
    fn from_git(stderr: &str) -> Self {
        let has = |patterns: &[&str]| patterns.iter().any(|pattern| stderr.contains(pattern));
        if developer_tools_missing(stderr) {
            Self::Other(GIT_MISSING.to_string())
        } else if has(&["No space left on device", "Disk quota exceeded"]) {
            Self::Space
        } else if has(&[
            "Could not resolve host",
            "Failed to connect",
            "Couldn't connect to server",
            "Operation too slow",
            "Connection timed out",
            "Connection refused",
            "Network is unreachable",
            "early EOF",
        ]) {
            Self::Network
        } else if has(&[
            "could not read Username",
            "could not read Password",
            "Authentication failed",
            "Permission denied (publickey",
            "Host key verification failed",
            "epository not found",
            "returned error: 403",
            "returned error: 404",
            "Could not read from remote repository",
        ]) {
            Self::Access
        } else {
            Self::Other(format!(
                "Git couldn't copy the project: {}",
                git_reason(stderr)
            ))
        }
    }

    fn from_location(error: std::io::Error) -> Self {
        match error.kind() {
            ErrorKind::StorageFull => Self::Space,
            ErrorKind::AlreadyExists | ErrorKind::DirectoryNotEmpty | ErrorKind::NotADirectory => {
                Self::NameTaken
            }
            _ => Self::Location,
        }
    }

    fn message(&self, repository: &Repository) -> String {
        let Repository { owner, name } = repository;
        match self {
            Self::Cancelled => "Cancelled.".to_string(),
            Self::Access => format!(
                "Couldn't open {owner}/{name} on GitHub. Check the name. If it's private, \
                 sign in to GitHub on this computer first."
            ),
            Self::Network => {
                "Couldn't reach GitHub. Check your internet connection and try again.".to_string()
            }
            Self::Space => "There isn't enough space on this disk.".to_string(),
            Self::Location => {
                "That folder can't be written to. Choose another location.".to_string()
            }
            Self::NameTaken => format!(
                "There's already something called “{name}” in that folder. \
                 Choose another location."
            ),
            Self::Other(message) => message.clone(),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Copy {
    Made(PathBuf),
    /// The same repository was already in that folder.
    Found(PathBuf),
}

#[derive(Default)]
struct CloneJob {
    cancelled: AtomicBool,
    child: Mutex<Option<Child>>,
}

impl CloneJob {
    fn cancel(&self) {
        let mut child = self.child.lock();
        self.cancelled.store(true, Ordering::Release);
        // The child is only taken out of here to be reaped, so its process id
        // still belongs to it.
        if let Some(child) = child.as_mut() {
            #[cfg(unix)]
            // SAFETY: the child leads the session it was started in, so this
            // reaches Git and the helpers it started, and nothing else.
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            let _ = child.kill();
        }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    fn run(
        &self,
        address: &str,
        protocols: &str,
        target: &Path,
        report: &dyn Fn(u8),
    ) -> Result<(), CloneFailure> {
        let mut command = git();
        command
            .env("GIT_ALLOW_PROTOCOL", protocols)
            // A stalled download ends by itself; a slow one is left alone.
            .args(["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=60"])
            .args(["-c", "gc.auto=0", "-c", "maintenance.auto=false"])
            .args(["clone", "--progress", "--"])
            .arg(address)
            .arg(target)
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Its own session, so `cancel` can end Git with its helpers, and so
            // ssh finds no terminal to wait for an answer in.
            // SAFETY: setsid is async-signal-safe and touches no shared state.
            unsafe {
                command.pre_exec(|| {
                    if libc::setsid() == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let stderr = {
            let mut slot = self.child.lock();
            if self.is_cancelled() {
                return Err(CloneFailure::Cancelled);
            }
            let mut child = command
                .spawn()
                .map_err(|error| CloneFailure::Other(start_failure(error)))?;
            let stderr = child.stderr.take();
            *slot = Some(child);
            stderr
        };
        let message = stderr.map_or_else(String::new, |stderr| read_clone_output(stderr, report));
        let child = self.child.lock().take();
        let finished = child
            .and_then(|mut child| child.wait().ok())
            .is_some_and(|status| status.success());
        if self.is_cancelled() {
            return Err(CloneFailure::Cancelled);
        }
        if finished {
            Ok(())
        } else {
            Err(CloneFailure::from_git(&message))
        }
    }
}

/// Follow Git's progress to the end and return what else it said.
fn read_clone_output(mut output: impl Read, report: &dyn Fn(u8)) -> String {
    let mut message = Vec::new();
    let mut line = Vec::new();
    let mut reported = 0;
    let mut chunk = [0; 4096];
    let mut finish_line = |line: &mut Vec<u8>| {
        match clone_percent(&String::from_utf8_lossy(line)) {
            Some(percent) if percent > reported => {
                reported = percent;
                report(percent);
            }
            Some(_) => {}
            None => {
                message.extend_from_slice(line);
                message.push(b'\n');
                let excess = message.len().saturating_sub(MAX_GIT_MESSAGE_BYTES);
                message.drain(..excess);
            }
        }
        line.clear();
    };
    while let Ok(read) = output.read(&mut chunk) {
        if read == 0 {
            break;
        }
        for &byte in &chunk[..read] {
            if byte == b'\r' || byte == b'\n' {
                finish_line(&mut line);
            } else if line.len() < MAX_GIT_MESSAGE_BYTES {
                line.push(byte);
            }
        }
    }
    finish_line(&mut line);
    String::from_utf8_lossy(&message).into_owned()
}

/// One bar for the whole copy. Downloading is most of it.
fn clone_percent(line: &str) -> Option<u8> {
    let (start, share, rest) = [
        (0, 80, "Receiving objects:"),
        (80, 12, "Resolving deltas:"),
        (92, 8, "Updating files:"),
    ]
    .into_iter()
    .find_map(|(start, share, label)| Some((start, share, line.strip_prefix(label)?)))?;
    let percent: u32 = rest.trim_start().split('%').next()?.parse().ok()?;
    u8::try_from(start + share * percent.min(100) / 100).ok()
}

/// Copy a repository into `location`. Git works in a hidden folder beside the
/// destination, which is moved into place once it is complete, so a copy that
/// fails or is cancelled leaves nothing that looks like a project, and nothing
/// the person already had is ever written to or removed.
fn copy_repository(
    job: &CloneJob,
    repository: &Repository,
    location: &Path,
    addresses: &[String],
    protocols: &str,
    report: &dyn Fn(u8),
) -> Result<Copy, CloneFailure> {
    let destination = location.join(&repository.name);
    if existing_copy(&destination, repository)? {
        return Ok(Copy::Found(destination));
    }
    let mut failure = CloneFailure::Access;
    for address in addresses {
        let staging = tempfile::Builder::new()
            .prefix(CLONE_STAGING_PREFIX)
            .tempdir_in(location)
            .map_err(CloneFailure::from_location)?;
        let copy = staging.path().join(&repository.name);
        match job.run(address, protocols, &copy, report) {
            Ok(()) => {
                std::fs::rename(&copy, &destination).map_err(CloneFailure::from_location)?;
                return Ok(Copy::Made(destination));
            }
            Err(CloneFailure::Access) => failure = CloneFailure::Access,
            Err(error) => {
                failure = error;
                break;
            }
        }
    }
    Err(failure)
}

/// Whether this repository is already there. Anything else with its name, apart
/// from an empty folder, is in the way.
fn existing_copy(destination: &Path, repository: &Repository) -> Result<bool, CloneFailure> {
    let metadata = match std::fs::symlink_metadata(destination) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CloneFailure::from_location(error)),
    };
    if !metadata.is_dir() {
        return Err(CloneFailure::NameTaken);
    }
    if !destination.join(".git").exists() {
        let mut entries = std::fs::read_dir(destination).map_err(CloneFailure::from_location)?;
        return if entries.next().is_none() {
            Ok(false)
        } else {
            Err(CloneFailure::NameTaken)
        };
    }
    let remotes =
        run(git_in(destination).args(["config", "--local", "--get-regexp", r"^remote\..*\.url$"]))
            .map_err(CloneFailure::Other)?;
    let is_this_one = String::from_utf8_lossy(&remotes.stdout)
        .lines()
        .filter_map(|line| line.split_once(' '))
        .filter_map(|(_, url)| Repository::from_remote(url))
        .any(|remote| remote.is(repository));
    if is_this_one {
        Ok(true)
    } else {
        Err(CloneFailure::NameTaken)
    }
}

// ---- Native dialogs --------------------------------------------------------

/// The closest folder that exists, so a default that has since moved, or a
/// mistyped path, still opens the dialog somewhere useful.
#[cfg(desktop)]
fn starting_folder(path: &str) -> Option<PathBuf> {
    let path = Path::new(path);
    path.ancestors()
        .filter(|folder| folder.is_absolute() && folder.parent().is_some())
        .find(|folder| folder.is_dir())
        .map(Path::to_path_buf)
}

#[cfg(desktop)]
pub(crate) async fn pick_folder(
    app: AppHandle,
    title: &'static str,
    default_path: Option<String>,
) -> Result<Option<PathBuf>, String> {
    let selected = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app
            .dialog()
            .file()
            .set_title(title)
            .set_can_create_directories(true);
        let default_path = acceptance::profile()
            .map(|profile| profile.root.join("projects").to_string_lossy().into_owned())
            .or(default_path);
        if let Some(folder) = default_path.as_deref().and_then(starting_folder) {
            dialog = dialog.set_directory(folder);
        }
        dialog.blocking_pick_folder()
    })
    .await
    .map_err(|error| format!("project picker failed: {error}"))?;
    selected
        .map(|selected| {
            selected
                .into_path()
                .map_err(|error| format!("project picker returned an unavailable path: {error}"))
        })
        .transpose()
}

#[cfg(mobile)]
pub(crate) async fn pick_folder(
    _app: AppHandle,
    _title: &'static str,
    _default_path: Option<String>,
) -> Result<Option<PathBuf>, String> {
    Err("native project selection is unavailable on this platform".to_string())
}

// ---- Commands --------------------------------------------------------------

fn ensure_current_document(
    authority: &NativeProjectAuthority,
    document: u64,
) -> Result<(), String> {
    if authority.main_document() == document {
        Ok(())
    } else {
        Err(OPEN_DOCUMENT_REPLACED.to_string())
    }
}

async fn off_main_thread<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("project setup stopped: {error}"))?
}

/// Set up Git in the folder the person just picked, or in a project that is
/// already open, and open it.
#[tauri::command]
pub(crate) async fn native_project_init(
    webview: tauri::Webview,
    authority: State<'_, NativeProjectAuthority>,
    sources: State<'_, ProjectSources>,
    root: String,
    document: u64,
) -> Result<String, String> {
    ensure_trusted_project_caller(webview.label())?;
    let authority = authority.inner().clone();
    let sources = sources.inner().clone();
    off_main_thread(move || init_project(&authority, &sources, &root, document)).await
}

/// Only a folder the person picked for this page, or a project already open,
/// can have Git set up in it. A pick is used once.
fn init_project(
    authority: &NativeProjectAuthority,
    sources: &ProjectSources,
    root: &str,
    document: u64,
) -> Result<String, String> {
    ensure_current_document(authority, document)?;
    let root = canonical_project_root(root)?;
    let picked = sources.take_folder(&root, document);
    if !picked && !authority.open_project_roots().contains(&root) {
        return Err("Choose this folder again to set up Git in it.".to_string());
    }
    let opened = set_up_git(&root).and_then(|()| {
        if picked {
            authority.authorize_native_open_for(&root, document)
        } else if authority.open_project_roots().contains(&root) {
            // Already open: Git grants it nothing new.
            Ok(root.to_string_lossy().into_owned())
        } else {
            // Closed while Git was being set up; it stays closed.
            Err("The project was closed before Git was set up.".to_string())
        }
    });
    if opened.is_err() && picked {
        sources.hold_folder(root, document);
    }
    opened
}

/// Ask where projects go. Picking a location opens nothing.
#[tauri::command]
pub(crate) async fn native_project_location(
    app: AppHandle,
    webview: tauri::Webview,
    authority: State<'_, NativeProjectAuthority>,
    sources: State<'_, ProjectSources>,
    default_path: Option<String>,
    document: u64,
) -> Result<Option<String>, String> {
    ensure_trusted_project_caller(webview.label())?;
    ensure_current_document(authority.inner(), document)?;
    let Some(picked) = pick_folder(app, "Choose where to save projects", default_path).await?
    else {
        return Ok(None);
    };
    ensure_current_document(authority.inner(), document)?;
    let location = picked
        .canonicalize()
        .map_err(|_| "That folder isn't available.".to_string())?;
    let display = location.to_string_lossy().into_owned();
    sources.hold_location(location, document);
    Ok(Some(display))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
enum CloneStatus {
    Cloned,
    Existing,
    Cancelled,
}

#[derive(Debug, Serialize)]
pub(crate) struct ClonedProject {
    status: CloneStatus,
    root: Option<String>,
}

/// Copy a GitHub repository into the location the person picked, and open it.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn native_project_clone(
    app: AppHandle,
    webview: tauri::Webview,
    authority: State<'_, NativeProjectAuthority>,
    sources: State<'_, ProjectSources>,
    owner: String,
    name: String,
    ssh: bool,
    document: u64,
) -> Result<ClonedProject, String> {
    ensure_trusted_project_caller(webview.label())?;
    let authority = authority.inner().clone();
    let sources = sources.inner().clone();
    let (repository, location) = clone_request(&authority, &sources, &owner, &name, document)?;
    let job = sources.begin_clone();
    off_main_thread(move || {
        let report = |percent: u8| {
            let _ = app.emit_to("main", CLONE_PROGRESS_EVENT, percent);
        };
        let copy = acceptance::require_local_project(&location.join(&repository.name))
            .map_err(CloneFailure::Other)
            .and_then(|()| {
                copy_repository(
                    &job,
                    &repository,
                    &location,
                    &repository.addresses(ssh),
                    "https:ssh",
                    &report,
                )
            });
        sources.end_clone(&job);
        let (status, root) = match copy {
            Ok(Copy::Made(root)) => (CloneStatus::Cloned, root),
            // Picking the location allowed new copies in it, not opening the
            // folders already there: the person says so for this one.
            Ok(Copy::Found(root)) => {
                if !confirm_existing(&app, &repository, &root) {
                    return Ok(ClonedProject {
                        status: CloneStatus::Cancelled,
                        root: None,
                    });
                }
                ensure_current_document(&authority, document)?;
                (CloneStatus::Existing, root)
            }
            Err(CloneFailure::Cancelled) => {
                return Ok(ClonedProject {
                    status: CloneStatus::Cancelled,
                    root: None,
                });
            }
            Err(failure) => return Err(failure.message(&repository)),
        };
        authority
            .authorize_native_open_for(&root, document)
            .map(|root| ClonedProject {
                status,
                root: Some(root),
            })
    })
    .await
}

/// The page that asks must be the current one, name a real GitHub repository,
/// and have had a location picked for it.
fn clone_request(
    authority: &NativeProjectAuthority,
    sources: &ProjectSources,
    owner: &str,
    name: &str,
    document: u64,
) -> Result<(Repository, PathBuf), String> {
    ensure_current_document(authority, document)?;
    let repository = Repository::new(owner, name)
        .ok_or_else(|| "That isn't a GitHub repository name.".to_string())?;
    let location = sources
        .location(document)
        .ok_or_else(|| "Choose where to save the project first.".to_string())?;
    Ok((repository, location))
}

#[cfg(desktop)]
fn confirm_existing(app: &AppHandle, repository: &Repository, root: &Path) -> bool {
    use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind};
    let folder = root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| repository.name.clone());
    let location = root
        .parent()
        .map(|parent| parent.to_string_lossy().into_owned())
        .unwrap_or_default();
    app.dialog()
        .message(format!(
            "{}/{} is already in \"{folder}\" in {location}. Open that copy?",
            repository.owner, repository.name
        ))
        .title("Open the copy you have?")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Open".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show()
}

#[cfg(mobile)]
fn confirm_existing(_app: &AppHandle, _repository: &Repository, _root: &Path) -> bool {
    false
}

#[tauri::command]
pub(crate) async fn native_project_clone_cancel(
    webview: tauri::Webview,
    sources: State<'_, ProjectSources>,
) -> Result<(), String> {
    ensure_trusted_project_caller(webview.label())?;
    sources.cancel_clone();
    Ok(())
}

#[cfg(test)]
#[path = "project_sources_tests.rs"]
mod tests;
