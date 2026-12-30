//! Metadata-only file references. Never admit a project or follow a symlink.
use super::*;

#[cfg(unix)]
fn inspect(root: &Path, path: &Path) -> Result<String, ()> {
    use sha2::{Digest, Sha256};
    let raw = path.to_str().ok_or(())?;
    if raw.len() > 4096
        || raw.chars().any(char::is_control)
        || !path.is_absolute()
        || raw
            .split('/')
            .skip(1)
            .any(|part| matches!(part, "" | "." | ".." | ".git"))
    {
        return Err(());
    }
    let relative = path.strip_prefix(root).map_err(|_| ())?;
    let mut parts = relative.components().peekable();
    let mut parent = open_directory_no_follow(root, "project").map_err(|_| ())?;
    for _ in 0..64 {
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
fn inspect(_: &Path, _: &Path) -> Result<String, ()> {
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
    let current = || {
        authority.main_document() == document
            && PTY_LIFECYCLES
                .lock()
                .live_with_generation(&thread_id, Some(generation))
                .is_ok()
    };
    if !current() {
        return Err("Terminal changed".into());
    }
    static INSPECTIONS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let permit = INSPECTIONS
        .try_acquire()
        .map_err(|_| "File inspection busy")?;
    let root = PathBuf::from(root);
    let lease = authority
        .claim_admitted_submission(&root)
        .map_err(|_| "Project unavailable")?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let _lease = lease;
        paths
            .iter()
            .map(|path| inspect(&root, Path::new(path)).ok())
            .collect()
    })
    .await
    .map_err(|_| "File inspection failed")?;
    if !current() {
        return Err("Terminal changed".into());
    }
    Ok(result)
}
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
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
        let folder = root.join("files");
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join("a b's 雪.png");
        std::fs::write(&file, b"x").unwrap();
        let stamp = inspect(&root, &file).unwrap();
        assert_eq!(inspect(&root, &file).unwrap(), stamp);
        std::fs::write(&file, b"changed").unwrap();
        assert_ne!(inspect(&root, &file).unwrap(), stamp);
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
            assert!(inspect(&root, &path).is_err());
        }
        std::fs::File::create(&file)
            .unwrap()
            .set_len(32 * 1024 * 1024 + 1)
            .unwrap();
        assert!(inspect(&root, &file).is_err());
    }
}
