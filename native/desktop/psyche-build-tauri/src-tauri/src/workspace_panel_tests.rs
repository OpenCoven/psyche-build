use super::*;
use std::ffi::{OsStr, OsString};
#[cfg(unix)]
use std::os::unix::fs::{symlink, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::{symlink_dir, symlink_file};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) fn path_text(path: &Path) -> &str {
    path.to_str().expect("test paths must be UTF-8")
}

pub(crate) struct TempTree {
    pub(crate) root: PathBuf,
}

impl TempTree {
    pub(crate) fn new(label: &str) -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock must be after the Unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "psyche-workspace-panels-{}-{}-{}",
            label,
            std::process::id(),
            nonce
        ));
        std::fs::create_dir_all(&root).expect("temporary tree must be created");
        Self { root }
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

pub(crate) fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(unix)]
fn write_test_executable(path: &Path, mode: u32) {
    std::fs::write(path, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

pub(crate) fn write_marker_executable(path: &Path) {
    std::fs::write(
        path,
        "#!/bin/sh\n: \"${PSYCHE_TEST_MARKER:?missing marker}\"\ntouch \"$PSYCHE_TEST_MARKER\"\n",
    )
    .unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
}

// Git invokes configured helpers through a POSIX shell on every platform,
// including Git for Windows. Forward slashes are required so the git config
// parser does not interpret backslashes as escape sequences (bad config
// line) and so the shell resolves the helper path.
pub(crate) fn shell_path(path: &Path) -> String {
    path_text(path).replace('\\', "/")
}

pub(crate) fn marker_command(helper: &Path, marker: &Path) -> String {
    format!(
        "PSYCHE_TEST_MARKER={} {}",
        shell_single_quote(&shell_path(marker)),
        shell_single_quote(&shell_path(helper))
    )
}

pub(crate) fn trusted_normalizing_clean_command() -> &'static str {
    "sed -e 's/[[:space:]]*$//'"
}

#[derive(Clone, Copy)]
pub(crate) enum TestSymlinkKind {
    Directory,
    File,
}

fn can_skip_symlink_test(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::Unsupported
    ) || matches!(error.raw_os_error(), Some(1314))
}

pub(crate) fn create_test_symlink(kind: TestSymlinkKind, target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    let result = {
        let _ = kind;
        symlink(target, link)
    };
    #[cfg(windows)]
    let result = match kind {
        TestSymlinkKind::Directory => symlink_dir(target, link),
        TestSymlinkKind::File => symlink_file(target, link),
    };
    #[cfg(all(not(unix), not(windows)))]
    let result: std::io::Result<()> = {
        let _ = (kind, target, link);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "symlinks unsupported on this target",
        ))
    };
    match result {
        Ok(()) => true,
        Err(error) if can_skip_symlink_test(&error) => false,
        Err(error) => panic!(
            "create test symlink '{}' -> '{}': {error}",
            link.display(),
            target.display()
        ),
    }
}

#[cfg(unix)]
#[test]
fn resolves_the_first_executable_on_path_to_its_canonical_path() {
    let tree = TempTree::new("coven-path-order");
    let first = tree.root.join("first");
    let second = tree.root.join("second");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::create_dir_all(&second).unwrap();
    write_test_executable(&first.join("real-coven"), 0o700);
    symlink(first.join("real-coven"), first.join("coven")).unwrap();
    write_test_executable(&second.join("coven"), 0o700);
    let path = std::env::join_paths([&first, &second]).unwrap();

    assert_eq!(
        which_on_path_with("coven", &path),
        Some(path_text(&first.join("real-coven").canonicalize().unwrap()).to_string())
    );
}

#[cfg(unix)]
#[test]
fn path_resolution_requires_effective_execute_access_and_rejects_directories() {
    let tree = TempTree::new("coven-path-executable");
    let non_executable = tree.root.join("non-executable");
    let group_only = tree.root.join("group-only");
    let other_only = tree.root.join("other-only");
    let directory = tree.root.join("directory");
    let executable = tree.root.join("executable");
    for dir in [
        &non_executable,
        &group_only,
        &other_only,
        &directory,
        &executable,
    ] {
        std::fs::create_dir_all(dir).unwrap();
    }

    write_test_executable(&non_executable.join("coven"), 0o600);
    write_test_executable(&group_only.join("coven"), 0o010);
    write_test_executable(&other_only.join("coven"), 0o001);
    std::fs::create_dir_all(directory.join("coven")).unwrap();
    write_test_executable(&executable.join("coven"), 0o700);
    let effective_uid = unsafe { libc::geteuid() };
    let mut search_dirs = vec![&non_executable];
    if effective_uid != 0 {
        search_dirs.extend([&group_only, &other_only]);
    }
    search_dirs.extend([&directory, &executable]);
    let path = std::env::join_paths(search_dirs).unwrap();

    assert_eq!(
        which_on_path_with("coven", &path),
        Some(path_text(&executable.join("coven").canonicalize().unwrap()).to_string())
    );
    assert!(!is_executable_file(&non_executable.join("coven")));
    assert!(!is_executable_file(&directory.join("coven")));
    if effective_uid == 0 {
        // POSIX grants root X_OK when any execute bit is set.
        assert!(is_executable_file(&group_only.join("coven")));
        assert!(is_executable_file(&other_only.join("coven")));
    } else {
        assert!(!is_executable_file(&group_only.join("coven")));
        assert!(!is_executable_file(&other_only.join("coven")));
    }
}

#[test]
fn appends_windows_pathext_entries_to_extensionless_executable_names() {
    let extensions = [
        OsString::from(".COM"),
        OsString::from(".EXE"),
        OsString::from(".CMD"),
    ];

    assert_eq!(
        executable_names_with_extensions(OsStr::new("node"), &extensions),
        vec![
            OsString::from("node.COM"),
            OsString::from("node.EXE"),
            OsString::from("node.CMD"),
        ]
    );
}

#[test]
fn preserves_an_explicit_windows_executable_extension() {
    let extensions = [OsString::from(".EXE"), OsString::from(".CMD")];

    assert_eq!(
        executable_names_with_extensions(OsStr::new("coven.cmd"), &extensions),
        vec![OsString::from("coven.cmd")]
    );
}

fn launch_options(
    launch_kind: Option<&str>,
    session_id: Option<&str>,
    command: Option<&str>,
    args: Option<&[&str]>,
) -> StartOptions {
    launch_options_with_env(launch_kind, session_id, command, args, None)
}

fn launch_options_with_env(
    launch_kind: Option<&str>,
    session_id: Option<&str>,
    command: Option<&str>,
    args: Option<&[&str]>,
    env: Option<&[(&str, &str)]>,
) -> StartOptions {
    StartOptions {
        thread_id: "launch-validation".to_string(),
        project_root: Some("/project".to_string()),
        cwd: None,
        launch_kind: launch_kind.map(str::to_string),
        coven_session_id: session_id.map(str::to_string),
        command: command.map(str::to_string),
        args: args.map(|values| values.iter().map(|value| (*value).to_string()).collect()),
        cols: None,
        rows: None,
        env: env.map(|values| {
            values
                .iter()
                .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
                .collect()
        }),
    }
}

fn native_code_options(
    session_id: Option<&str>,
    command: Option<&str>,
    args: Option<&[&str]>,
) -> StartOptions {
    launch_options_with_env(Some("coven-code"), session_id, command, args, None)
}

#[test]
fn accepts_exact_native_coven_code_and_attach_launches() {
    let coven = "/canonical/bin/coven";
    let session_id = "12345678-1234-4abc-8def-1234567890ab";
    let code = native_code_options(None, Some(coven), Some(&[]));
    let attach = launch_options(
        Some("coven-attach"),
        Some(session_id),
        Some(coven),
        Some(&["attach", session_id]),
    );

    assert_eq!(validate_coven_launch_with(&code, Some(coven)), Ok(()));
    assert_eq!(validate_coven_launch_with(&attach, Some(coven)), Ok(()));
}

#[test]
fn rejects_legacy_native_coven_chat_launch_kind_after_workspace_migration() {
    let legacy = launch_options_with_env(
        Some("coven-chat"),
        None,
        Some("/canonical/bin/coven"),
        None,
        Some(&[]),
    );

    assert_eq!(
        validate_coven_launch_with(&legacy, Some("/canonical/bin/coven")),
        Err("unsupported launch kind: coven-chat".to_string())
    );
}

#[test]
fn rejects_invalid_native_coven_launch_environments() {
    let coven = "/canonical/bin/coven";
    let code_envs = [
        Some(&[("COVEN_SESSION_SOURCE", "psyche-build")][..]),
        Some(&[("OTHER", "value")][..]),
        Some(&[("COVEN_SESSION_SOURCE", "psyche-build"), ("OTHER", "value")][..]),
    ];
    for env in code_envs {
        let code = launch_options_with_env(Some("coven-code"), None, Some(coven), Some(&[]), env);
        assert_eq!(
            validate_coven_launch_with(&code, Some(coven)),
            Err("coven-code does not accept launch environment entries".to_string())
        );
    }

    let no_env_code = launch_options_with_env(Some("coven-code"), None, Some(coven), None, None);
    assert_eq!(
        validate_coven_launch_with(&no_env_code, Some(coven)),
        Ok(())
    );

    let empty_env_code =
        launch_options_with_env(Some("coven-code"), None, Some(coven), Some(&[]), Some(&[]));
    assert_eq!(
        validate_coven_launch_with(&empty_env_code, Some(coven)),
        Ok(())
    );

    for env in [
        Some(&[("COVEN_SESSION_SOURCE", "psyche-build")][..]),
        Some(&[("OTHER", "value")][..]),
    ] {
        let attach = launch_options_with_env(
            Some("coven-attach"),
            Some("safe"),
            Some(coven),
            Some(&["attach", "safe"]),
            env,
        );
        assert_eq!(
            validate_coven_launch_with(&attach, Some(coven)),
            Err("coven-attach does not accept launch environment entries".to_string())
        );
    }

    let empty_env_attach = launch_options_with_env(
        Some("coven-attach"),
        Some("safe"),
        Some(coven),
        Some(&["attach", "safe"]),
        Some(&[]),
    );
    assert_eq!(
        validate_coven_launch_with(&empty_env_attach, Some(coven)),
        Ok(())
    );
}

#[test]
fn scrubs_inherited_coven_source_from_native_coven_launches() {
    let mut code_without_env = CommandBuilder::new("/bin/coven");
    code_without_env.env(COVEN_SESSION_SOURCE, "psyche-build");
    apply_launch_env(&mut code_without_env, None, Some("coven-code"));
    assert_eq!(code_without_env.get_env(COVEN_SESSION_SOURCE), None);

    let empty_env = HashMap::new();
    let mut code_with_empty_env = CommandBuilder::new("/bin/coven");
    code_with_empty_env.env(COVEN_SESSION_SOURCE, "psyche-build");
    apply_launch_env(
        &mut code_with_empty_env,
        Some(&empty_env),
        Some("coven-code"),
    );
    assert_eq!(code_with_empty_env.get_env(COVEN_SESSION_SOURCE), None);

    let mut attach_without_env = CommandBuilder::new("/bin/coven");
    attach_without_env.env(COVEN_SESSION_SOURCE, "psyche-build");
    apply_launch_env(&mut attach_without_env, None, Some("coven-attach"));
    assert_eq!(attach_without_env.get_env(COVEN_SESSION_SOURCE), None);

    let mut attach_with_empty_env = CommandBuilder::new("/bin/coven");
    attach_with_empty_env.env(COVEN_SESSION_SOURCE, "psyche-build");
    apply_launch_env(
        &mut attach_with_empty_env,
        Some(&empty_env),
        Some("coven-attach"),
    );
    assert_eq!(attach_with_empty_env.get_env(COVEN_SESSION_SOURCE), None);

    let mut legacy = CommandBuilder::new("/bin/zsh");
    legacy.env(COVEN_SESSION_SOURCE, "inherited");
    apply_launch_env(&mut legacy, None, None);
    assert_eq!(
        legacy.get_env(COVEN_SESSION_SOURCE),
        Some(std::ffi::OsStr::new("inherited"))
    );
}

#[cfg(unix)]
#[test]
fn native_coven_env_runs_the_command_with_session_source_unset() {
    for kind in [NativeLaunchKind::CovenCode, NativeLaunchKind::CovenAttach] {
        let status = std::process::Command::new("/usr/bin/env")
                .env(COVEN_SESSION_SOURCE, "inherited")
                .env("TMUX", "inherited")
                .args(native_launch_env_args(&kind))
                .args(["/bin/sh", "-c", r#"test -z "${COVEN_SESSION_SOURCE+x}" && test -z "${TMUX+x}" && test "$PSYCHE_NATIVE_CONTAINER" = 1"#])
                .status()
                .expect("run the native launch environment");
        assert!(status.success(), "{kind:?} command failed with {status}");
    }
}

#[test]
fn empty_descriptor_environment_values_still_unset_variables() {
    let env = HashMap::from([("REMOVE_ME".to_string(), String::new())]);
    let mut command = CommandBuilder::new("/bin/zsh");
    command.env("REMOVE_ME", "inherited");

    apply_launch_env(&mut command, Some(&env), None);

    assert_eq!(command.get_env("REMOVE_ME"), None);
}

#[test]
fn preserves_legacy_launches_without_a_launch_kind() {
    let legacy = launch_options_with_env(
        None,
        Some("ignored"),
        Some("/bin/zsh"),
        Some(&["-l"]),
        Some(&[("LEGACY_ENV", "unrestricted")]),
    );
    assert_eq!(validate_coven_launch_with(&legacy, None), Ok(()));
}

#[test]
fn rejects_malformed_or_unresolved_native_coven_launches() {
    let coven = "/canonical/bin/coven";
    let session_id = "12345678-1234-4abc-8def-1234567890ab";
    let invalid = [
        (
            native_code_options(Some(session_id), Some(coven), None),
            "coven-code does not accept a session id",
        ),
        (
            native_code_options(
                None,
                Some(coven),
                Some(&["code", "--session-id", session_id]),
            ),
            "coven-code does not accept launch arguments",
        ),
        (
            native_code_options(
                Some(session_id),
                Some(coven),
                Some(&[
                    "code",
                    "--session-id",
                    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                ]),
            ),
            "coven-code does not accept a session id",
        ),
        (
            native_code_options(Some("../unsafe"), Some(coven), None),
            "coven-code does not accept a session id",
        ),
        (
            native_code_options(None, Some("/wrong/coven"), Some(&[])),
            "Coven launch command does not match the resolved executable",
        ),
        (
            native_code_options(None, Some(coven), Some(&["code", session_id])),
            "coven-code does not accept launch arguments",
        ),
        (
            native_code_options(
                None,
                Some(coven),
                Some(&["code", "--session-id", session_id, "extra"]),
            ),
            "coven-code does not accept launch arguments",
        ),
        (
            launch_options(
                Some("coven-attach"),
                None,
                Some(coven),
                Some(&["attach", "safe"]),
            ),
            "coven-attach requires a session id",
        ),
        (
            launch_options(
                Some("coven-attach"),
                Some("../unsafe"),
                Some(coven),
                Some(&["attach", "../unsafe"]),
            ),
            "coven-attach session id is unsafe",
        ),
        (
            launch_options(
                Some("coven-attach"),
                Some("safe"),
                Some(coven),
                Some(&["attach"]),
            ),
            "coven-attach requires exactly 'attach' and the validated session id",
        ),
        (
            launch_options(
                Some("coven-attach"),
                Some("safe"),
                Some(coven),
                Some(&["attach", "other"]),
            ),
            "coven-attach requires exactly 'attach' and the validated session id",
        ),
        (
            launch_options(Some("unknown"), None, Some(coven), Some(&["chat"])),
            "unsupported launch kind: unknown",
        ),
    ];

    for (options, expected) in invalid {
        assert_eq!(
            validate_coven_launch_with(&options, Some(coven)),
            Err(expected.to_string())
        );
    }
    let code = native_code_options(None, Some(coven), Some(&[]));
    assert_eq!(
        validate_coven_launch_with(&code, None),
        Err("Coven executable not found".to_string())
    );
}

#[cfg(unix)]
#[test]
fn dropping_an_attach_client_writer_types_nothing_into_the_terminal() {
    fn bytes_seen_by_terminal(
        writer_for: impl Fn(&dyn portable_pty::MasterPty) -> Box<dyn Write + Send>,
    ) -> Vec<u8> {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        // Open the terminal side the way the tmux server holds an
        // attached client's terminal, and read it raw.
        let master_fd = pair.master.as_raw_fd().unwrap();
        let tty_path = unsafe { std::ffi::CStr::from_ptr(libc::ptsname(master_fd)) }
            .to_string_lossy()
            .into_owned();
        let slave = std::fs::OpenOptions::new()
            .read(true)
            .open(&tty_path)
            .unwrap();
        let fd = slave.as_raw_fd();
        let mut termios: libc::termios = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::tcgetattr(fd, &mut termios) }, 0);
        unsafe { libc::cfmakeraw(&mut termios) };
        termios.c_cc[libc::VMIN] = 0;
        termios.c_cc[libc::VTIME] = 2;
        assert_eq!(unsafe { libc::tcsetattr(fd, libc::TCSANOW, &termios) }, 0);

        let mut writer = writer_for(pair.master.as_ref());
        writer.write_all(b"typed").unwrap();
        writer.flush().unwrap();
        drop(writer);

        let mut seen = Vec::new();
        let mut buffer = [0u8; 64];
        loop {
            let read = unsafe { libc::read(fd, buffer.as_mut_ptr().cast(), buffer.len()) };
            if read <= 0 {
                break;
            }
            seen.extend_from_slice(&buffer[..read as usize]);
        }
        seen
    }

    // The stock writer appends Enter and Ctrl-D as it closes: to a tmux
    // client that is a keystroke into the durable shell.
    let stock = bytes_seen_by_terminal(|master| master.take_writer().unwrap());
    assert!(stock.ends_with(&[b'\n', 0x04]), "{stock:?}");

    let attach = bytes_seen_by_terminal(|master| pty_launch::attach_client_writer(master).unwrap());
    assert_eq!(attach, b"typed");
}

#[test]
fn attach_clients_belong_to_the_document_that_started_them() {
    let mut clients = pty_launch::AttachClients::default();
    let first = clients.document();
    assert!(clients.record(first, "kept", 5));

    // A reload takes the previous document's clients in one step, and
    // their exits are not reported to the new page.
    assert_eq!(
        clients.begin_document(first + 1),
        vec![("kept".to_string(), 5)]
    );
    assert!(!clients.report_exit("kept", 5));

    // An attach the old document started that lands after the reload is
    // refused, and its exit is not reported either.
    assert!(!clients.record(first, "late", 6));
    assert!(!clients.report_exit("late", 6));

    // A client of the live document reports its exit and is forgotten,
    // so the next reload has nothing to release for it.
    let second = clients.document();
    assert_ne!(first, second);
    assert!(clients.record(second, "live", 7));
    assert!(clients.report_exit("live", 7));
    assert!(clients.begin_document(second + 1).is_empty());

    // A raw pty_start process is never listed: its exit is reported.
    assert!(clients.report_exit("work", 8));
}

// Serializes tests that use the process-wide attach-client registry.
pub(super) static ATTACH_CLIENT_TEST: Mutex<()> = Mutex::new(());

#[test]
fn a_new_main_document_releases_only_current_attach_clients() {
    let _serial = ATTACH_CLIENT_TEST.lock();
    let starting = format!("reload-attach-starting-{}", std::process::id());
    let unknown = format!("reload-attach-unknown-{}", std::process::id());
    let reserved = PendingPtyStart::reserve(&starting).unwrap();
    let generation = reserved.token.generation;
    let previous = {
        let mut clients = pty_launch::ATTACH_CLIENTS.lock();
        let document = clients.document();
        assert!(clients.record(document, &starting, generation));
        assert!(clients.record(document, &unknown, 7));
        clients.begin_document(document + 1)
    };
    assert_eq!(pty_launch::release_attach_clients(previous), 1);
    let mut clients = pty_launch::ATTACH_CLIENTS.lock();
    let next = clients.document() + 1;
    assert!(clients.begin_document(next).is_empty());
    drop(clients);
    drop(reserved);
}

#[test]
fn an_attach_from_a_replaced_document_is_refused_before_it_starts() {
    let _serial = ATTACH_CLIENT_TEST.lock();
    let current = pty_launch::ATTACH_CLIENTS.lock().document();
    assert!(pty_launch::admit_attach_document(current).is_ok());
    for wrong in [current.wrapping_sub(1), current + 1] {
        assert_eq!(
            pty_launch::admit_attach_document(wrong).unwrap_err(),
            "the window reloaded while this pane was attaching"
        );
    }
}

#[test]
fn an_attach_request_without_its_document_is_rejected() {
    let request = serde_json::json!({ "threadId": "t", "sessionId": "s" });
    assert!(serde_json::from_value::<pty_launch::PtyAttachOptions>(request.clone()).is_err());
    let mut named = request;
    named["document"] = serde_json::json!(3);
    let options: pty_launch::PtyAttachOptions = serde_json::from_value(named).unwrap();
    assert_eq!(options.document, 3);
}

#[test]
fn releasing_an_attach_client_never_stops_a_newer_pty_under_the_same_id() {
    let _serial = ATTACH_CLIENT_TEST.lock();
    let thread_id = format!("reload-attach-stale-{}", std::process::id());
    let stale = PendingPtyStart::reserve(&thread_id).unwrap();
    let stale_generation = stale.token.generation;
    drop(stale);
    let newer = PendingPtyStart::reserve(&thread_id).unwrap();
    assert!(newer.token.generation > stale_generation);
    {
        let mut clients = pty_launch::ATTACH_CLIENTS.lock();
        let document = clients.document();
        assert!(clients.record(document, &thread_id, stale_generation));
    }
    let previous = {
        let mut clients = pty_launch::ATTACH_CLIENTS.lock();
        let next = clients.document() + 1;
        clients.begin_document(next)
    };
    assert!(previous.contains(&(thread_id.clone(), stale_generation)));

    assert_eq!(pty_launch::release_attach_clients(previous), 0);
    // Nothing will report the stale client's exit, so it is not
    // remembered as released.
    assert!(pty_launch::ATTACH_CLIENTS
        .lock()
        .report_exit(&thread_id, stale_generation));
    drop(newer);
    // The newer reservation was never asked to stop, so it releases cleanly.
    assert!(PendingPtyStart::reserve(&thread_id).is_ok());
}

#[test]
fn reserves_thread_before_invalid_cwd_validation_and_releases_on_failure() {
    let tree = TempTree::new("pty-reservation-order");
    let thread_id = format!("duplicate-{}", tree.root.display());
    let reserved = PendingPtyStart::reserve(&thread_id).unwrap();
    let duplicate = StartOptions {
        thread_id: thread_id.clone(),
        project_root: None,
        cwd: Some("/definitely/missing".to_string()),
        launch_kind: None,
        coven_session_id: None,
        command: None,
        args: None,
        cols: None,
        rows: None,
        env: None,
    };

    let error = prepare_pty_start(&duplicate).unwrap_err();
    assert!(error.contains("already running"));
    drop(reserved);

    let invalid = StartOptions {
        project_root: Some(path_text(&tree.root.join("missing")).to_string()),
        ..duplicate
    };
    assert!(prepare_pty_start(&invalid).is_err());
    assert!(PendingPtyStart::reserve(&thread_id).is_ok());
}

#[test]
fn parses_feature_flag_values_without_mutating_process_environment() {
    assert!(feature_flag_value(None, true));
    assert!(!feature_flag_value(None, false));
    assert!(feature_flag_value(Some("1"), false));
    assert!(feature_flag_value(Some("true"), false));
    assert!(!feature_flag_value(Some("0"), true));
    assert!(!feature_flag_value(Some(" FALSE "), true));
    assert!(!feature_flag_value(Some("off"), true));
    assert!(!feature_flag_value(Some("Disabled"), true));
}

fn save_temp_paths(target: &Path) -> Vec<PathBuf> {
    let prefix = format!(
        "{}.psyche-save-",
        target
            .file_name()
            .expect("save target must have a file name")
            .to_string_lossy()
    );
    std::fs::read_dir(target.parent().expect("save target must have a parent"))
        .expect("save target parent must be readable")
        .map(|entry| entry.expect("directory entry must be readable").path())
        .filter(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().starts_with(&prefix))
                .unwrap_or(false)
        })
        .collect()
}

#[test]
fn resolves_existing_paths_inside_the_project() {
    let tree = TempTree::new("inside");
    let nested = tree.root.join("src").join("main.rs");
    std::fs::create_dir_all(nested.parent().unwrap()).unwrap();
    std::fs::write(&nested, "fn main() {}\n").unwrap();

    let resolved = resolve_project_path(path_text(&tree.root), path_text(&nested)).unwrap();

    assert_eq!(resolved, nested.canonicalize().unwrap());
}

#[test]
fn rejects_parent_traversal_and_sibling_prefixes() {
    let tree = TempTree::new("outside");
    let project = tree.root.join("project");
    let sibling = tree.root.join("project-copy");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&sibling).unwrap();
    let sibling_file = sibling.join("secret.txt");
    std::fs::write(&sibling_file, "secret\n").unwrap();

    assert!(resolve_project_path(path_text(&project), "../project-copy/secret.txt").is_err());
    assert!(resolve_project_path(path_text(&project), path_text(&sibling_file)).is_err());

    let relative_error = fs_write_text(
        path_text(&project).to_string(),
        "../project-copy/secret.txt".to_string(),
        "clobbered\n".to_string(),
        "secret\n".to_string(),
    )
    .unwrap_err();
    let absolute_error = fs_write_text(
        path_text(&project).to_string(),
        path_text(&sibling_file).to_string(),
        "clobbered\n".to_string(),
        "secret\n".to_string(),
    )
    .unwrap_err();
    #[cfg(unix)]
    {
        assert!(relative_error.contains("outside project root"));
        assert!(absolute_error.contains("outside project root"));
    }
    #[cfg(not(unix))]
    {
        assert!(relative_error.contains("require POSIX descriptor-relative operations"));
        assert!(absolute_error.contains("require POSIX descriptor-relative operations"));
    }
    assert_eq!(std::fs::read(&sibling_file).unwrap(), b"secret\n");
}

#[cfg(unix)]
#[test]
fn rejects_symlinks_that_escape_the_project() {
    use std::os::unix::fs::symlink;

    let tree = TempTree::new("symlink");
    let project = tree.root.join("project");
    let outside = tree.root.join("outside.txt");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(&outside, "secret\n").unwrap();
    let link = project.join("linked-secret.txt");
    symlink(&outside, &link).unwrap();

    assert!(resolve_project_path(path_text(&project), path_text(&link)).is_err());
    let error = fs_write_text(
        path_text(&project).to_string(),
        path_text(&link).to_string(),
        "clobbered\n".to_string(),
        "secret\n".to_string(),
    )
    .unwrap_err();
    assert!(error.contains("outside project root"));
    assert_eq!(std::fs::read(&outside).unwrap(), b"secret\n");
}

#[cfg(unix)]
#[test]
fn saves_contained_text_atomically_and_preserves_permissions() {
    let tree = TempTree::new("save");
    let target = tree.root.join("notes.txt");
    std::fs::write(&target, "before\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o4750)).unwrap();
    }
    let permissions_before = std::fs::metadata(&target).unwrap().permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        assert_eq!(permissions_before.mode() & 0o7777, 0o4750);
    }

    let saved = fs_write_text(
        path_text(&tree.root).to_string(),
        path_text(&target).to_string(),
        "after\n".to_string(),
        "before\n".to_string(),
    )
    .unwrap();

    assert_eq!(saved.path, target.canonicalize().unwrap().to_string_lossy());
    assert_eq!(saved.text, "after\n");
    assert_eq!(saved.size, 6);
    assert_eq!(std::fs::read(&target).unwrap(), b"after\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let permissions_after = std::fs::metadata(&target).unwrap().permissions();
        assert_eq!(permissions_after.mode(), permissions_before.mode());
        assert_eq!(permissions_after.mode() & 0o7777, 0o4750);
    }
    assert!(save_temp_paths(&target).is_empty());
}

#[cfg(unix)]
#[test]
fn rejects_stale_saves_without_mutation_or_temp_files() {
    let tree = TempTree::new("stale-save");
    let target = tree.root.join("notes.txt");
    std::fs::write(&target, "current\n").unwrap();

    let error = fs_write_text(
        path_text(&tree.root).to_string(),
        path_text(&target).to_string(),
        "replacement\n".to_string(),
        "stale\n".to_string(),
    )
    .unwrap_err();

    assert!(error.contains("changed on disk"));
    assert_eq!(std::fs::read(&target).unwrap(), b"current\n");
    assert!(save_temp_paths(&target).is_empty());
}

#[cfg(unix)]
#[test]
fn rejects_content_changes_before_the_atomic_commit() {
    let tree = TempTree::new("save-race-content");
    let target = tree.root.join("notes.txt");
    std::fs::write(&target, "before\n").unwrap();

    let error = fs_write_text_with_before_commit(
        path_text(&tree.root).to_string(),
        path_text(&target).to_string(),
        "editor\n".to_string(),
        "before\n".to_string(),
        || {
            std::fs::write(&target, "external\n").unwrap();
        },
    )
    .unwrap_err();

    assert!(error.contains("changed on disk"));
    assert_eq!(std::fs::read(&target).unwrap(), b"external\n");
    assert!(save_temp_paths(&target).is_empty());
}

#[cfg(unix)]
#[test]
fn rejects_target_deletion_before_the_atomic_commit() {
    let tree = TempTree::new("save-race-delete");
    let target = tree.root.join("notes.txt");
    std::fs::write(&target, "before\n").unwrap();

    let error = fs_write_text_with_before_commit(
        path_text(&tree.root).to_string(),
        path_text(&target).to_string(),
        "editor\n".to_string(),
        "before\n".to_string(),
        || {
            std::fs::remove_file(&target).unwrap();
        },
    )
    .unwrap_err();

    assert!(error.contains("changed on disk"));
    assert!(!target.exists());
    assert!(save_temp_paths(&target).is_empty());
}

#[cfg(unix)]
#[test]
fn rejects_target_replacement_before_the_atomic_commit() {
    let tree = TempTree::new("save-race-replace");
    let target = tree.root.join("notes.txt");
    let moved_target = tree.root.join("notes-original.txt");
    std::fs::write(&target, "before\n").unwrap();

    let error = fs_write_text_with_before_commit(
        path_text(&tree.root).to_string(),
        path_text(&target).to_string(),
        "editor\n".to_string(),
        "before\n".to_string(),
        || {
            std::fs::rename(&target, &moved_target).unwrap();
            std::fs::write(&target, "replacement\n").unwrap();
        },
    )
    .unwrap_err();

    assert!(error.contains("changed on disk"));
    assert_eq!(std::fs::read(&target).unwrap(), b"replacement\n");
    assert_eq!(std::fs::read(&moved_target).unwrap(), b"before\n");
    assert!(save_temp_paths(&target).is_empty());
}

#[cfg(unix)]
#[test]
fn rejects_parent_replacement_with_an_outside_symlink_before_commit() {
    use std::os::unix::fs::symlink;

    let tree = TempTree::new("save-race-parent");
    let project = tree.root.join("project");
    let parent = project.join("src");
    let moved_parent = project.join("src-original");
    let target = parent.join("notes.txt");
    let moved_target = moved_parent.join("notes.txt");
    let outside = tree.root.join("outside");
    let outside_target = outside.join("notes.txt");
    std::fs::create_dir_all(&parent).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(&target, "before\n").unwrap();
    std::fs::write(&outside_target, "outside\n").unwrap();

    let error = fs_write_text_with_before_commit(
        path_text(&project).to_string(),
        path_text(&target).to_string(),
        "editor\n".to_string(),
        "before\n".to_string(),
        || {
            std::fs::rename(&parent, &moved_parent).unwrap();
            symlink(&outside, &parent).unwrap();
        },
    )
    .unwrap_err();

    assert!(error.contains("outside project root") || error.contains("parent changed"));
    assert_eq!(std::fs::read(&outside_target).unwrap(), b"outside\n");
    assert_eq!(std::fs::read(&moved_target).unwrap(), b"before\n");
    assert!(save_temp_paths(&moved_target).is_empty());
    assert!(save_temp_paths(&outside_target).is_empty());
}

#[test]
fn invalid_utf8_is_binary_and_cannot_be_saved_as_text() {
    let tree = TempTree::new("invalid-utf8");
    let target = tree.root.join("invalid.txt");
    let original = [0xff, 0xfe, b'x'];
    std::fs::write(&target, original).unwrap();

    let preview = fs_read_text(
        path_text(&tree.root).to_string(),
        path_text(&target).to_string(),
    )
    .unwrap();
    assert!(preview.binary);
    assert!(preview.text.is_empty());

    let error = fs_write_text(
        path_text(&tree.root).to_string(),
        path_text(&target).to_string(),
        "replacement\n".to_string(),
        String::new(),
    )
    .unwrap_err();
    #[cfg(unix)]
    assert!(error.contains("file is not valid UTF-8"));
    #[cfg(not(unix))]
    assert!(error.contains("require POSIX descriptor-relative operations"));
    assert_eq!(std::fs::read(&target).unwrap(), original);
    assert!(save_temp_paths(&target).is_empty());
}

#[test]
fn nul_anywhere_in_the_bounded_preview_is_binary() {
    let tree = TempTree::new("late-nul");
    let target = tree.root.join("binary.txt");
    let mut original = vec![b'a'; 9000];
    original[8500] = 0;
    std::fs::write(&target, original).unwrap();

    let preview = fs_read_text(
        path_text(&tree.root).to_string(),
        path_text(&target).to_string(),
    )
    .unwrap();

    assert!(preview.binary);
    assert!(preview.text.is_empty());
}
