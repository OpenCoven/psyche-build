//! Metadata-only file references. Never admit a project or follow a symlink.
use super::*;

// This is only an additional restriction on an already admitted project.
// Never reconstruct it from a session name or a client-supplied root.
#[derive(Clone, Debug)]
pub(crate) struct Workspace {
    document: u64,
    path: PathBuf,
    directory: (u64, u64),
}

impl Workspace {
    #[cfg(unix)]
    pub(crate) fn capture(cwd: &OpenedPtyCwd, document: u64) -> Option<Self> {
        Some(Self {
            document,
            path: cwd.canonical_path.clone(),
            directory: cwd.directory_identity()?,
        })
    }

    #[cfg(not(unix))]
    pub(crate) fn capture(_: &OpenedPtyCwd, _: u64) -> Option<Self> {
        None
    }

    fn matches(&self, document: u64, path: &Path) -> bool {
        self.document == document && self.path.as_os_str() == path.as_os_str()
    }
}

// The create and attach commands are separate. Consume a short-lived binding
// once, on first attach. Restored sessions lack proof and cannot inspect files.
type Pending = HashMap<String, (std::time::Instant, Workspace)>;
static PENDING: Lazy<Mutex<Pending>> = Lazy::new(|| Mutex::new(HashMap::new()));
const TTL: std::time::Duration = std::time::Duration::from_secs(60);

pub(crate) fn remember(id: &str, workspace: Option<Workspace>) {
    let mut pending = PENDING.lock();
    pending.remove(id);
    pending.retain(|_, (created, _)| created.elapsed() < TTL);
    if let Some(binding) = workspace.filter(|_| pending.len() < 128) {
        pending.insert(id.to_owned(), (std::time::Instant::now(), binding));
    }
}

pub(crate) fn take(id: &str, thread: &str, document: u64) -> Option<Workspace> {
    let (created, workspace) = PENDING.lock().remove(id)?;
    (id == thread && workspace.document == document && created.elapsed() < TTL).then_some(workspace)
}

#[cfg(unix)]
fn inspect(workspace: &Workspace, path: &Path) -> Result<String, ()> {
    use std::os::unix::fs::MetadataExt;
    let root = &workspace.path;
    use sha2::{Digest, Sha256};
    let raw = path.to_str().ok_or(())?;
    if raw.len() > 4096
        || raw.chars().any(char::is_control)
        || !path.is_absolute()
        || raw
            .split('/')
            .skip(1)
            .any(|part| matches!(part, "" | "." | "..") || part.eq_ignore_ascii_case(".git"))
    {
        return Err(());
    }
    if !path.starts_with(root) || path == root || !root.is_absolute() {
        return Err(());
    }
    let mut parts = path.components().skip(1).peekable();
    let mut parent = open_directory_no_follow(Path::new("/"), "volume").map_err(|_| ())?;
    let depth = root.components().count() - 1;
    for level in 0..128 {
        if level == depth {
            let meta = parent.metadata().map_err(|_| ())?;
            if (meta.dev(), meta.ino()) != workspace.directory {
                return Err(());
            }
        }
        let Some(std::path::Component::Normal(name)) = parts.next() else {
            return Err(());
        };
        let name = c_name(name).map_err(|_| ())?;
        let last = parts.peek().is_none();
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if last { 0 } else { libc::O_DIRECTORY };
        // SAFETY: the directory handle and NUL-terminated component live through openat.
        let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(());
        }
        // SAFETY: successful openat returns a new owned descriptor.
        let file = unsafe { std::fs::File::from_raw_fd(fd) };
        if last {
            let meta = file.metadata().map_err(|_| ())?;
            if !meta.is_file() || meta.len() > 32 * 1024 * 1024 {
                return Err(());
            }
            let identity = format!("{:?}", metadata_file_state(&meta));
            return Ok(Sha256::digest(identity.as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect());
        }
        parent = file;
    }
    Err(())
}

#[cfg(not(unix))]
fn inspect(_: &Workspace, _: &Path) -> Result<String, ()> {
    Err(())
}

#[tauri::command]
pub(crate) async fn terminal_file_stamps(
    webview: tauri::Webview,
    authority: State<'_, NativeProjectAuthority>,
    document: u64,
    root: String,
    thread_id: String,
    generation: u64,
    paths: Vec<String>,
) -> Result<Vec<Option<String>>, String> {
    ensure_trusted_pty_caller(webview.label())?;
    validate_pty_thread_id(&thread_id)?;
    if paths.is_empty()
        || paths.len() > 16
        || paths.iter().any(|s| s.len() > 4096)
        || root.len() > 4096
    {
        return Err("Invalid file selection".into());
    }
    let root = PathBuf::from(root);
    let current = || {
        if authority.main_document() != document {
            return None;
        }
        let registry = PTY_LIFECYCLES.lock();
        let session = registry
            .live_with_generation(&thread_id, Some(generation))
            .ok()?;
        session
            .attachment_workspace
            .as_ref()
            .filter(|w| w.matches(document, &root))
            .cloned()
    };
    let workspace = current().ok_or("Terminal workspace unavailable")?;
    static INSPECTIONS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let permit = INSPECTIONS
        .try_acquire()
        .map_err(|_| "File inspection busy")?;
    let lease = authority
        .claim_file_inspection(&root)
        .map_err(|_| "Project unavailable")?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let _lease = lease;
        paths
            .iter()
            .map(|path| inspect(&workspace, Path::new(path)).ok())
            .collect()
    })
    .await
    .map_err(|_| "File inspection failed")?;
    if current().is_none() || authority.claim_admitted_submission(&root).is_err() {
        return Err("Terminal changed".into());
    }
    Ok(result)
}
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    fn capture(root: &Path) -> Workspace {
        let name = root.to_str().unwrap();
        Workspace::capture(&open_pty_cwd(name, name).unwrap(), 1).unwrap()
    }
    #[test]
    fn file_selection_never_authorizes_a_new_project() {
        let root = tempfile::tempdir().unwrap();
        let authority = NativeProjectAuthority::default();
        assert!(authority.claim_admitted_submission(root.path()).is_err());
        assert!(authority.open_project_roots().is_empty());
        assert!(ensure_trusted_pty_caller("preview").is_err());
    }

    #[test]
    fn checks_each_component_and_detects_changed_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let workspace = capture(&root);
        let folder = root.join("files");
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join("a b's 雪.png");
        std::fs::write(&file, b"x").unwrap();
        let stamp = inspect(&workspace, &file).unwrap();
        assert_eq!(inspect(&workspace, &file).unwrap(), stamp);
        std::fs::write(&file, b"changed").unwrap();
        assert_ne!(inspect(&workspace, &file).unwrap(), stamp);
        symlink(&file, root.join("alias")).unwrap();
        symlink(&folder, root.join("sub")).unwrap();
        for path in [
            folder,
            root.join("alias"),
            root.join("sub/a b's 雪.png"),
            root.join("../other"),
            root.join("missing"),
            root.join("bad\n.png"),
            root.join(".git/config"),
        ] {
            assert!(inspect(&workspace, &path).is_err());
        }
        std::fs::File::create(&file)
            .unwrap()
            .set_len(32 * 1024 * 1024 + 1)
            .unwrap();
        assert!(inspect(&workspace, &file).is_err());
    }

    #[test]
    fn reserves_git_metadata_components_regardless_of_volume_case_rules() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let workspace = capture(&root);
        for (name, allowed) in [
            ("nested/.GiT/config", false),
            (".GIT", false),
            (".github/readme", true),
            (".gitignore", true),
        ] {
            let file = root.join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, b"x").unwrap();
            assert_eq!(inspect(&workspace, &file).is_ok(), allowed, "{name}");
        }
    }

    #[test]
    fn rejects_replaced_project_ancestor() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let parent = base.join("parent");
        let root = parent.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("fixture");
        std::fs::write(&path, b"x").unwrap();
        let workspace = capture(&root);
        let moved = base.join("moved");
        std::fs::rename(&parent, &moved).unwrap();
        symlink(&moved, &parent).unwrap();
        assert!(inspect(&workspace, &path).is_err());
    }
}

#[cfg(all(test, unix))]
mod binding_tests {
    use super::*;
    #[test]
    fn first_attach_only_accepts_the_original_document_and_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let cwd = open_pty_cwd(root.to_str().unwrap(), root.to_str().unwrap()).unwrap();
        let binding = Workspace::capture(&cwd, 37).unwrap();
        assert!(binding.matches(37, &root));
        assert!(!binding.matches(38, &root));
        assert!(!binding.matches(37, &root.join("different")));
        remember("attachment-fixture", Some(binding));
        assert!(take("attachment-fixture", "different", 37).is_none());
        assert!(take("attachment-fixture", "attachment-fixture", 37).is_none());
    }
}

#[cfg(all(test, unix))]
#[test]
fn stalled_inspection_keeps_revocation_closed_and_retryable() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let authority = NativeProjectAuthority::default();
    authority.reconcile_startup_roots(&[]).unwrap();
    authority.authorize_native_open(&root).unwrap();
    let lease = authority.claim_file_inspection(&root).unwrap();
    let closer = authority.clone();
    let path = root.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let _ = tx.send(closer.revoke_native_open(&path));
    });
    let result = rx.recv_timeout(std::time::Duration::from_secs(2));
    let closed = authority.claim_admitted_submission(&root).is_err();
    drop(lease);
    worker.join().unwrap();
    assert!(matches!(result, Ok(Err(_))));
    assert!(closed);
    assert!(authority.revoke_native_open(&root).unwrap());
    assert!(authority.open_project_roots().is_empty());
}
