use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const SESSION_ID_MAX: usize = 96;
const MAX_CAPTURE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum NativeLaunchKind {
    Shell,
    Psyche,
    CovenCode,
    CovenAttach,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NativeSessionCreate {
    pub(crate) id: String,
    pub(crate) project_root: String,
    pub(crate) cwd: String,
    pub(crate) launch_kind: NativeLaunchKind,
    pub(crate) coven_session_id: Option<String>,
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= SESSION_ID_MAX
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

pub(crate) fn session_name(id: &str) -> Result<String, String> {
    if !valid_id(id) {
        return Err("invalid native session id".to_string());
    }
    let encoded = id
        .as_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(format!("psyche-{encoded}"))
}

pub(crate) fn session_id_from_name(name: &str) -> Option<String> {
    let encoded = name.strip_prefix("psyche-")?;
    if !encoded.is_ascii() || encoded.is_empty() || encoded.len() % 2 != 0 {
        return None;
    }
    let bytes = (0..encoded.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&encoded[index..index + 2], 16).ok())
        .collect::<Option<Vec<_>>>()?;
    let id = String::from_utf8(bytes).ok()?;
    valid_id(&id).then_some(id)
}

pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(crate) fn native_socket_path() -> Result<PathBuf, String> {
    if let Some(profile) = crate::acceptance::profile() {
        return Ok(profile.root.join("run/tmux.sock"));
    }
    let home = crate::platform::home_directory()
        .ok_or_else(|| "home directory is unavailable".to_string())?;
    Ok(PathBuf::from(home)
        .join(".psyche")
        .join("macos-app")
        .join("native-sessions.sock"))
}

fn ensure_native_session_dir(socket: &Path) -> Result<(), String> {
    let parent = socket
        .parent()
        .ok_or_else(|| "native session socket has no parent".to_string())?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| error.to_string())?;
    Ok(())
}

pub(crate) fn build_create_args(
    socket: &Path,
    request: &NativeSessionCreate,
    command: &str,
    args: &[String],
) -> Result<Vec<String>, String> {
    let name = session_name(&request.id)?;
    if matches!(request.launch_kind, NativeLaunchKind::CovenAttach) {
        let id = request
            .coven_session_id
            .as_deref()
            .ok_or_else(|| "Coven launch requires a session id".to_string())?;
        if !crate::coven_sessions::is_safe_session_id(id) {
            return Err("Coven session id is unsafe".to_string());
        }
    }
    let shell_command = std::iter::once(command)
        .chain(args.iter().map(String::as_str))
        .map(shell_quote)
        .collect::<Vec<_>>()
        .join(" ");
    Ok(vec![
        "-S".into(),
        socket.to_string_lossy().into_owned(),
        "new-session".into(),
        "-d".into(),
        "-s".into(),
        name,
        "-c".into(),
        request.cwd.clone(),
        shell_command,
    ])
}

pub(crate) fn build_list_args(socket: &Path) -> Vec<String> {
    vec![
        "-S".into(),
        socket.to_string_lossy().into_owned(),
        "list-sessions".into(),
        "-F".into(),
        "#{session_name}".into(),
    ]
}

// tmux accepts a unique prefix by default. A vanished session must never
// redirect an operation to a longer name, even after discovery succeeded.
fn exact_session_target(id: &str) -> Result<String, String> {
    Ok(format!("={}", session_name(id)?))
}

pub(crate) fn build_stop_args(socket: &Path, id: &str) -> Result<Vec<String>, String> {
    Ok(vec![
        "-S".into(),
        socket.to_string_lossy().into_owned(),
        "kill-session".into(),
        "-t".into(),
        exact_session_target(id)?,
    ])
}

pub(crate) fn build_capture_args(socket: &Path, id: &str) -> Result<Vec<String>, String> {
    Ok(vec![
        "-S".into(),
        socket.to_string_lossy().into_owned(),
        "capture-pane".into(),
        "-p".into(),
        "-e".into(),
        "-S".into(),
        "-".into(),
        "-t".into(),
        // capture-pane expects a pane target. The colon selects the active
        // pane of the exact session instead of matching a window name.
        format!("{}:", exact_session_target(id)?),
    ])
}

pub(crate) fn build_attach_args(socket: &Path, id: &str) -> Result<Vec<String>, String> {
    Ok(vec![
        "-S".into(),
        socket.to_string_lossy().into_owned(),
        "attach-session".into(),
        "-d".into(),
        "-t".into(),
        exact_session_target(id)?,
    ])
}

pub(crate) fn ensure_trusted_caller(label: &str) -> Result<(), String> {
    if label == "main" {
        return Ok(());
    }
    Err(format!(
        "native session storage is only available to trusted webview 'main'; rejected caller '{label}'"
    ))
}

pub(crate) fn tmux_command(args: Vec<String>) -> Result<Command, String> {
    let tmux = crate::which_on_path("tmux")
        .ok_or_else(|| "tmux is unavailable; install tmux and restart Psyche".to_string())?;
    let mut command = Command::new(tmux);
    if crate::acceptance::active() {
        command.args(["-f", "/dev/null"]);
    }
    command.args(args);
    Ok(command)
}

fn tmux_output(args: Vec<String>) -> Result<Output, String> {
    tmux_command(args)?
        .output()
        .map_err(|error| format!("failed to run tmux: {error}"))
}

fn tmux_error(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).trim().to_string()
}

fn claim_native_session_submission(
    authority: &crate::NativeProjectAuthority,
    request: &NativeSessionCreate,
) -> Result<crate::NativeProjectSubmissionLease, String> {
    authority
        .claim_submission(Path::new(&request.project_root))
        .map_err(|error| format!("native session project authority is unavailable: {error}"))
}

#[tauri::command]
pub(crate) fn native_session_create(
    webview: tauri::Webview,
    authority: tauri::State<'_, crate::NativeProjectAuthority>,
    request: NativeSessionCreate,
) -> Result<(), String> {
    ensure_trusted_caller(webview.label())?;
    let _submission_lease = claim_native_session_submission(authority.inner(), &request)?;
    let opened_cwd = crate::open_pty_cwd(&request.project_root, &request.cwd)?;
    let mut canonical_request = request;
    canonical_request.cwd = opened_cwd.canonical_path.to_string_lossy().into_owned();
    let (command, args) = crate::native_launch_command(&canonical_request)?;
    let socket = native_socket_path()?;
    ensure_native_session_dir(&socket)?;
    let output = tmux_output(build_create_args(
        &socket,
        &canonical_request,
        &command,
        &args,
    )?)?;
    drop(opened_cwd);
    if output.status.success() {
        Ok(())
    } else {
        Err(tmux_error(&output))
    }
}

/// Session reads wait on tmux, which can stall for seconds (it pauses for
/// each attach client it is hanging up), and one capture held the main thread
/// for 1.6 s during a restore (#649). They run on a worker thread instead; the
/// page awaits each one, so the order of its requests does not change.
pub(crate) async fn tmux_off_main_thread<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("tmux request stopped: {error}"))?
}

#[tauri::command]
pub(crate) async fn native_session_list(webview: tauri::Webview) -> Result<Vec<String>, String> {
    ensure_trusted_caller(webview.label())?;
    tmux_off_main_thread(list_native_sessions).await
}

fn list_native_sessions() -> Result<Vec<String>, String> {
    list_native_sessions_at(&native_socket_path()?)
}

/// tmux is reached only through its socket file. Without the file there is no
/// server to ask, but tmux says so as "error connecting to <path> (No such file
/// or directory)", which is not one of its "no server" messages. Reporting that
/// as a failed lookup would leave every restored pane unable to Retry or close.
/// A link at that path is not treated as missing.
fn native_socket_missing(socket: &Path) -> bool {
    matches!(std::fs::symlink_metadata(socket), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}

fn list_native_sessions_at(socket: &Path) -> Result<Vec<String>, String> {
    if native_socket_missing(socket) {
        return Ok(Vec::new());
    }
    let output = tmux_output(build_list_args(socket))?;
    if !output.status.success() {
        let stderr = tmux_error(&output);
        if no_server(socket, &stderr) {
            return Ok(Vec::new());
        }
        return Err(stderr);
    }
    parse_sessions(&output.stdout)
}

// Diagnostics can contain the socket path. A substring in that path or a
// generic connection failure is not confirmation that a shell is gone.
fn no_server(socket: &Path, stderr: &str) -> bool {
    stderr == format!("no server running on {}", socket.display())
}

fn parse_sessions(stdout: &[u8]) -> Result<Vec<String>, String> {
    let invalid = || "invalid tmux session list".to_string();
    let mut ids = Vec::new();
    for name in std::str::from_utf8(stdout).map_err(|_| invalid())?.lines() {
        if name.is_empty() {
            return Err(invalid());
        }
        if name.starts_with("psyche-") {
            let id = session_id_from_name(name).ok_or_else(invalid)?;
            if session_name(&id)? != name || ids.contains(&id) {
                return Err(invalid());
            }
            ids.push(id);
        }
    }
    Ok(ids)
}

#[tauri::command]
pub(crate) fn native_session_stop(webview: tauri::Webview, id: String) -> Result<(), String> {
    ensure_trusted_caller(webview.label())?;
    stop_native_session_at(&native_socket_path()?, &id)
}

fn stop_native_session_at(socket: &Path, id: &str) -> Result<(), String> {
    let args = build_stop_args(socket, id)?;
    if native_socket_missing(socket) {
        return Ok(());
    }
    let output = tmux_output(args)?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = tmux_error(&output);
    if stderr == format!("can't find session: {}", session_name(id)?) || no_server(socket, &stderr)
    {
        return Ok(());
    }
    Err(format!("failed to stop native session {id}: {stderr}"))
}

#[tauri::command]
pub(crate) async fn native_session_capture(
    webview: tauri::Webview,
    id: String,
) -> Result<Vec<u8>, String> {
    ensure_trusted_caller(webview.label())?;
    tmux_off_main_thread(move || capture_native_session(&id)).await
}

fn capture_native_session(id: &str) -> Result<Vec<u8>, String> {
    let output = tmux_output(build_capture_args(&native_socket_path()?, id)?)?;
    if !output.status.success() {
        return Err(tmux_error(&output));
    }
    if output.stdout.len() > MAX_CAPTURE_BYTES {
        return Err("native session capture exceeds maximum size".to_string());
    }
    Ok(output.stdout)
}

#[cfg(test)]
mod tests {
    use super::{
        build_attach_args, build_capture_args, build_create_args, build_list_args, build_stop_args,
        claim_native_session_submission, list_native_sessions_at, native_socket_missing,
        session_name, shell_quote, stop_native_session_at, NativeLaunchKind, NativeSessionCreate,
    };
    use std::path::Path;

    fn request(kind: NativeLaunchKind) -> NativeSessionCreate {
        NativeSessionCreate {
            id: "session-1".to_string(),
            project_root: "/repo".to_string(),
            cwd: "/repo/worktree".to_string(),
            launch_kind: kind,
            coven_session_id: None,
        }
    }

    #[test]
    fn discovery_requires_unambiguous_results() {
        let socket = Path::new("/tmp/socket");
        assert!(!super::no_server(socket, "failed to connect"));
        assert!(!super::no_server(
            socket,
            "no server running on another socket"
        ));
        assert_eq!(super::parse_sessions(b""), Ok(vec![]));
        assert_eq!(
            super::parse_sessions(b"other\npsyche-7461\n"),
            Ok(vec!["ta".to_string()])
        );
        for bad in [
            "psyche-a雪",
            "psyche-61\npsyche-61",
            "psyche-6A",
            "psyche-61\npsyche-invalid",
            "\n",
        ] {
            assert!(super::parse_sessions(bad.as_bytes()).is_err());
        }
        assert!(super::parse_sessions(&[0xff]).is_err());
    }

    #[test]
    fn uses_an_explicit_isolated_socket_for_every_tmux_operation() {
        let socket = Path::new("/tmp/psyche-native.sock");
        assert_eq!(
            &build_list_args(socket)[0..2],
            ["-S", "/tmp/psyche-native.sock"]
        );
        assert_eq!(
            &build_stop_args(socket, "session-1").unwrap()[0..2],
            ["-S", "/tmp/psyche-native.sock"]
        );
        assert_eq!(
            &build_capture_args(socket, "session-1").unwrap()[0..2],
            ["-S", "/tmp/psyche-native.sock"]
        );
        assert_eq!(
            &build_create_args(socket, &request(NativeLaunchKind::Shell), "/bin/zsh", &[]).unwrap()
                [0..2],
            ["-S", "/tmp/psyche-native.sock"]
        );
    }

    #[test]
    fn a_missing_socket_file_means_no_server_for_list_and_stop() {
        let tree = tempfile::TempDir::new().unwrap();
        let socket = tree.path().join("native-sessions.sock");
        assert!(native_socket_missing(&socket));
        assert_eq!(list_native_sessions_at(&socket), Ok(Vec::new()));
        assert_eq!(stop_native_session_at(&socket, "session-1"), Ok(()));
        // An invalid id is still refused before anything else.
        assert!(stop_native_session_at(&socket, "../bad").is_err());
    }

    #[test]
    fn a_present_socket_path_is_not_missing() {
        let tree = tempfile::TempDir::new().unwrap();
        let file = tree.path().join("native-sessions.sock");
        std::fs::write(&file, b"").unwrap();
        assert!(!native_socket_missing(&file));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_at_the_socket_path_is_not_missing_even_when_dangling() {
        let tree = tempfile::TempDir::new().unwrap();
        let link = tree.path().join("linked.sock");
        std::os::unix::fs::symlink(tree.path().join("absent"), &link).unwrap();
        assert!(!native_socket_missing(&link));
    }

    #[test]
    fn missing_sessions_must_not_target_longer_names_by_prefix() {
        let socket = Path::new("/tmp/test.sock");
        let id = "tfoo-1";
        let target = format!("={}", session_name(id).unwrap());
        assert_eq!(build_stop_args(socket, id).unwrap().last(), Some(&target));
        assert_eq!(build_attach_args(socket, id).unwrap().last(), Some(&target));
        assert_eq!(
            build_capture_args(socket, id).unwrap().last(),
            Some(&format!("{target}:"))
        );
    }

    #[test]
    fn derives_bounded_opaque_tmux_names() {
        assert_eq!(
            session_name("session-1").unwrap(),
            "psyche-73657373696f6e2d31"
        );
        assert!(session_name("bad id").is_err());
        assert!(session_name(&"x".repeat(97)).is_err());
    }

    #[test]
    fn native_session_create_claims_open_project_authority() {
        let tree = tempfile::TempDir::new().unwrap();
        let root = tree.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let authority = crate::NativeProjectAuthority::default();
        authority.reconcile_startup_roots(&[]).unwrap();
        authority.authorize_native_open(&root).unwrap();
        let mut request = request(NativeLaunchKind::Shell);
        request.project_root = root.to_string_lossy().into_owned();
        request.cwd = request.project_root.clone();

        let lease = claim_native_session_submission(&authority, &request).unwrap();
        assert!(authority
            .open_project_roots()
            .contains(&root.canonicalize().unwrap()));
        drop(lease);

        authority.revoke_native_open(&root).unwrap();
        assert!(claim_native_session_submission(&authority, &request).is_err());
    }

    #[test]
    fn quotes_each_trusted_command_argument() {
        assert_eq!(shell_quote("plain"), "'plain'");
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[test]
    fn coven_attach_launch_requires_a_safe_session_id() {
        let mut launch = request(NativeLaunchKind::CovenAttach);
        launch.coven_session_id = Some("valid:session-1".to_string());
        assert!(build_create_args(
            Path::new("/tmp/socket"),
            &launch,
            "/usr/local/bin/coven",
            &["attach".to_string(), "valid:session-1".to_string()]
        )
        .is_ok());
        launch.coven_session_id = Some("../unsafe".to_string());
        assert!(build_create_args(
            Path::new("/tmp/socket"),
            &launch,
            "/usr/local/bin/coven",
            &["attach".to_string(), "../unsafe".to_string()]
        )
        .is_err());
    }

    #[test]
    fn coven_code_launch_does_not_require_or_quote_a_session_id() {
        let launch: NativeSessionCreate = serde_json::from_value(serde_json::json!({
            "id": "session-1",
            "projectRoot": "/repo",
            "cwd": "/repo/worktree",
            "launchKind": "coven-code"
        }))
        .expect("bare Coven CLI request should deserialize");

        let create_args = build_create_args(
            Path::new("/tmp/socket"),
            &launch,
            "/usr/local/bin/coven",
            &[],
        )
        .unwrap();
        assert_eq!(
            create_args.last().map(String::as_str),
            Some("'/usr/local/bin/coven'")
        );
    }

    #[test]
    fn accepts_canonical_native_coven_code_request() {
        let launch: NativeSessionCreate = serde_json::from_value(serde_json::json!({
            "id": "session-1",
            "projectRoot": "/repo",
            "cwd": "/repo/worktree",
            "launchKind": "coven-code"
        }))
        .expect("canonical Coven CLI request should deserialize");

        assert_eq!(launch.launch_kind, NativeLaunchKind::CovenCode);
        assert_eq!(
            serde_json::to_value(&launch.launch_kind).unwrap(),
            serde_json::json!("coven-code")
        );
        let create_args = build_create_args(
            Path::new("/tmp/socket"),
            &launch,
            "/usr/local/bin/coven",
            &[],
        )
        .unwrap();
        assert_eq!(
            create_args.last().map(String::as_str),
            Some("'/usr/local/bin/coven'")
        );
    }

    #[test]
    fn rejects_legacy_native_coven_chat_request() {
        let result = serde_json::from_value::<NativeSessionCreate>(serde_json::json!({
            "id": "session-1",
            "projectRoot": "/repo",
            "cwd": "/repo/worktree",
            "launchKind": "coven-chat",
            "covenSessionId": "valid:session-1"
        }));

        assert!(result.is_err());
    }

    #[test]
    fn attach_uses_the_owned_socket_and_stable_session_name() {
        assert_eq!(
            build_attach_args(Path::new("/tmp/native.sock"), "session-1").unwrap(),
            vec![
                "-S",
                "/tmp/native.sock",
                "attach-session",
                "-d",
                "-t",
                "=psyche-73657373696f6e2d31",
            ]
        );
    }
}

#[cfg(all(test, unix))]
mod private_tmux;
