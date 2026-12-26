use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Instant;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::net::UnixListener;

use serde_json::json;
use tokio::net::TcpSocket;

use super::*;

static TEMP_TREE_COUNTER: AtomicUsize = AtomicUsize::new(0);
const FAKE_SERVER_ACCEPT_TIMEOUT: Duration = Duration::from_secs(2);
const FAKE_SERVER_IO_TIMEOUT: Duration = Duration::from_secs(1);
const FAKE_SERVER_POLL_INTERVAL: Duration = Duration::from_millis(10);
const FAKE_SERVER_REQUEST_TIMEOUT: Duration = Duration::from_secs(1);
const FAKE_SERVER_STALL_TIMEOUT: Duration = Duration::from_secs(4);

struct TempTree {
    root: PathBuf,
}

struct FakeServer {
    requests: Receiver<Vec<u8>>,
    shutdown: Sender<()>,
    thread: Option<JoinHandle<Result<(), String>>>,
    expected_exchanges: usize,
    completed_exchanges: Arc<AtomicUsize>,
}

#[cfg(unix)]
struct TempSocket {
    path: PathBuf,
}

impl TempTree {
    fn new(name: &str) -> Self {
        let suffix = TEMP_TREE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "psyche-build-coven-sessions-{name}-{}-{suffix}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        Self { root }
    }

    fn directory(&self, name: &str) -> PathBuf {
        let path = self.root.join(name);
        fs::create_dir_all(&path).unwrap();
        path
    }
}

fn run_git(cwd: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .status()
        .unwrap();
    assert!(status.success(), "git {args:?} failed in {}", cwd.display());
}

fn initialize_git_repo(path: &Path) {
    run_git(path, &["init", "-q"]);
    run_git(path, &["config", "user.name", "Psyche Tests"]);
    run_git(
        path,
        &["config", "user.email", "psyche-tests@example.invalid"],
    );
    run_git(path, &["commit", "--allow-empty", "-qm", "baseline"]);
}

impl Drop for TempTree {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}

impl FakeServer {
    fn recv_request(&self) -> Vec<u8> {
        self.requests
            .recv_timeout(FAKE_SERVER_REQUEST_TIMEOUT)
            .expect("fake server did not receive a request before the deadline")
    }

    fn finish(mut self) {
        let completed = self.completed_exchanges.load(Ordering::Acquire);
        if completed != self.expected_exchanges {
            self.stop_and_join(true);
            panic!(
                "fake server consumed {completed} of {} scripted exchanges",
                self.expected_exchanges
            );
        }
        self.stop_and_join(true);
    }

    fn cancel(mut self) {
        self.stop_and_join(true);
    }

    fn stop_and_join(&mut self, report_failure: bool) {
        let _ = self.shutdown.send(());
        let Some(thread) = self.thread.take() else {
            return;
        };
        let result = thread.join();
        if !report_failure {
            return;
        }
        match result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => panic!("fake server failed: {error}"),
            Err(_) => panic!("fake server thread panicked"),
        }
    }
}

impl Drop for FakeServer {
    fn drop(&mut self) {
        if self.thread.is_none() {
            return;
        }
        let report_failure = !thread::panicking();
        let completed = self.completed_exchanges.load(Ordering::Acquire);
        self.stop_and_join(report_failure);
        if report_failure && completed != self.expected_exchanges {
            panic!(
                "fake server dropped after consuming {completed} of {} scripted exchanges",
                self.expected_exchanges
            );
        }
    }
}

#[cfg(unix)]
impl TempSocket {
    fn new(name: &str) -> Self {
        let suffix = TEMP_TREE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = PathBuf::from(format!(
            "/tmp/pbcoven-{name}-{}-{suffix}.sock",
            std::process::id()
        ));
        Self { path }
    }
}

#[cfg(unix)]
impl Drop for TempSocket {
    fn drop(&mut self) {
        match fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => panic!("failed to clean up {}: {error}", self.path.display()),
        }
    }
}

fn http_json(body: &[u8]) -> Vec<u8> {
    let mut response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .into_bytes();
    response.extend_from_slice(body);
    response
}

fn expected_request(method: &str, path: &str) -> Vec<u8> {
    format!(
            "{method} {path} HTTP/1.1\r\nHost: coven\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
        )
        .into_bytes()
}

fn assert_server_requests(server: &FakeServer, paths: &[&str]) {
    for path in paths {
        assert_eq!(server.recv_request(), expected_request("GET", path));
    }
}

fn unavailable_tcp_socket() -> TcpSocket {
    // Reserve the port without listening so parallel fixtures cannot take it.
    // Depending on the OS, connecting is refused or reaches the adapter deadline.
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    socket
}

fn spawn_tcp_server(responses: Vec<Vec<u8>>) -> (CovenEndpoint, FakeServer) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let (request_tx, request_rx) = mpsc::channel();
    let (shutdown_tx, shutdown_rx) = mpsc::channel();
    let expected_exchanges = responses.len();
    let completed_exchanges = Arc::new(AtomicUsize::new(0));
    let thread_completed_exchanges = Arc::clone(&completed_exchanges);
    let handle = thread::spawn(move || -> Result<(), String> {
        for response in responses {
            let Some(mut stream) = accept_tcp_connection(&listener, &shutdown_rx)? else {
                return Ok(());
            };
            configure_fake_tcp_stream(&stream)?;
            let mut request = Vec::new();
            stream
                .read_to_end(&mut request)
                .map_err(|error| format!("failed to read fake TCP request: {error}"))?;
            request_tx
                .send(request)
                .map_err(|_| "fake TCP request receiver closed".to_string())?;
            stream
                .write_all(&response)
                .map_err(|error| format!("failed to write fake TCP response: {error}"))?;
            thread_completed_exchanges.fetch_add(1, Ordering::Release);
            stream
                .shutdown(Shutdown::Write)
                .map_err(|error| format!("failed to close fake TCP response: {error}"))?;
        }
        Ok(())
    });
    (
        CovenEndpoint::Http(address),
        FakeServer {
            requests: request_rx,
            shutdown: shutdown_tx,
            thread: Some(handle),
            expected_exchanges,
            completed_exchanges,
        },
    )
}

fn spawn_stalling_tcp_server() -> (CovenEndpoint, FakeServer) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let (request_tx, request_rx) = mpsc::channel();
    let (shutdown_tx, shutdown_rx) = mpsc::channel();
    let completed_exchanges = Arc::new(AtomicUsize::new(0));
    let handle = thread::spawn(move || -> Result<(), String> {
        let Some(mut stream) = accept_tcp_connection(&listener, &shutdown_rx)? else {
            return Ok(());
        };
        configure_fake_tcp_stream(&stream)?;
        let mut request = Vec::new();
        stream
            .read_to_end(&mut request)
            .map_err(|error| format!("failed to read stalling TCP request: {error}"))?;
        request_tx
            .send(request)
            .map_err(|_| "stalling TCP request receiver closed".to_string())?;
        match shutdown_rx.recv_timeout(FAKE_SERVER_STALL_TIMEOUT) {
            Ok(()) | Err(RecvTimeoutError::Disconnected) => Ok(()),
            Err(RecvTimeoutError::Timeout) => {
                Err("stalling TCP server cancellation deadline elapsed".to_string())
            }
        }
    });
    (
        CovenEndpoint::Http(address),
        FakeServer {
            requests: request_rx,
            shutdown: shutdown_tx,
            thread: Some(handle),
            expected_exchanges: 1,
            completed_exchanges,
        },
    )
}

#[cfg(unix)]
fn spawn_unix_server(socket: &Path, responses: Vec<Vec<u8>>) -> FakeServer {
    let listener = UnixListener::bind(socket).unwrap();
    listener.set_nonblocking(true).unwrap();
    let (request_tx, request_rx) = mpsc::channel();
    let (shutdown_tx, shutdown_rx) = mpsc::channel();
    let expected_exchanges = responses.len();
    let completed_exchanges = Arc::new(AtomicUsize::new(0));
    let thread_completed_exchanges = Arc::clone(&completed_exchanges);
    let handle = thread::spawn(move || -> Result<(), String> {
        for response in responses {
            let Some(mut stream) = accept_unix_connection(&listener, &shutdown_rx)? else {
                return Ok(());
            };
            configure_fake_unix_stream(&stream)?;
            let mut request = Vec::new();
            stream
                .read_to_end(&mut request)
                .map_err(|error| format!("failed to read fake Unix request: {error}"))?;
            request_tx
                .send(request)
                .map_err(|_| "fake Unix request receiver closed".to_string())?;
            stream
                .write_all(&response)
                .map_err(|error| format!("failed to write fake Unix response: {error}"))?;
            thread_completed_exchanges.fetch_add(1, Ordering::Release);
            stream
                .shutdown(Shutdown::Write)
                .map_err(|error| format!("failed to close fake Unix response: {error}"))?;
        }
        Ok(())
    });
    FakeServer {
        requests: request_rx,
        shutdown: shutdown_tx,
        thread: Some(handle),
        expected_exchanges,
        completed_exchanges,
    }
}

fn accept_tcp_connection(
    listener: &TcpListener,
    shutdown: &Receiver<()>,
) -> Result<Option<TcpStream>, String> {
    let deadline = Instant::now() + FAKE_SERVER_ACCEPT_TIMEOUT;
    loop {
        match listener.accept() {
            Ok((stream, _)) => return Ok(Some(stream)),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(error) => return Err(format!("fake TCP accept failed: {error}")),
        }
        if wait_for_fake_server_work(shutdown, deadline)? {
            return Ok(None);
        }
    }
}

fn configure_fake_tcp_stream(stream: &TcpStream) -> Result<(), String> {
    stream
        .set_nonblocking(false)
        .map_err(|error| format!("failed to make fake TCP stream blocking: {error}"))?;
    stream
        .set_read_timeout(Some(FAKE_SERVER_IO_TIMEOUT))
        .map_err(|error| format!("failed to set fake TCP read timeout: {error}"))?;
    stream
        .set_write_timeout(Some(FAKE_SERVER_IO_TIMEOUT))
        .map_err(|error| format!("failed to set fake TCP write timeout: {error}"))
}

#[cfg(unix)]
fn accept_unix_connection(
    listener: &UnixListener,
    shutdown: &Receiver<()>,
) -> Result<Option<UnixStream>, String> {
    let deadline = Instant::now() + FAKE_SERVER_ACCEPT_TIMEOUT;
    loop {
        match listener.accept() {
            Ok((stream, _)) => return Ok(Some(stream)),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(error) => return Err(format!("fake Unix accept failed: {error}")),
        }
        if wait_for_fake_server_work(shutdown, deadline)? {
            return Ok(None);
        }
    }
}

#[cfg(unix)]
fn configure_fake_unix_stream(stream: &UnixStream) -> Result<(), String> {
    stream
        .set_nonblocking(false)
        .map_err(|error| format!("failed to make fake Unix stream blocking: {error}"))?;
    stream
        .set_read_timeout(Some(FAKE_SERVER_IO_TIMEOUT))
        .map_err(|error| format!("failed to set fake Unix read timeout: {error}"))?;
    stream
        .set_write_timeout(Some(FAKE_SERVER_IO_TIMEOUT))
        .map_err(|error| format!("failed to set fake Unix write timeout: {error}"))
}

fn wait_for_fake_server_work(shutdown: &Receiver<()>, deadline: Instant) -> Result<bool, String> {
    let now = Instant::now();
    if now >= deadline {
        return Err("fake server accept deadline elapsed".to_string());
    }
    let wait = FAKE_SERVER_POLL_INTERVAL.min(deadline.duration_since(now));
    match shutdown.recv_timeout(wait) {
        Ok(()) | Err(RecvTimeoutError::Disconnected) => Ok(true),
        Err(RecvTimeoutError::Timeout) => Ok(false),
    }
}

fn assert_adapter_state(response: &CovenSessionsResponse, status: &str, message: Option<&str>) {
    assert_eq!(response.status, status);
    assert!(response.sessions.is_empty());
    assert_eq!(response.message.as_deref(), message);
}

#[test]
fn windows_unavailable_response_has_only_status_and_reason() {
    assert_eq!(
        serde_json::to_value(windows_transport_unavailable_response()).unwrap(),
        json!({
            "status": "unavailable",
            "reason": "local Coven Unix socket transport is unsupported on Windows"
        })
    );
}

#[test]
fn collects_only_configured_unicode_coven_environment_values() {
    let env = coven_environment([
        ("COVEN_SOCKET", Some(OsString::from("/tmp/coven.sock"))),
        ("COVEN_HOME", None),
        ("COVEN_URL", Some(OsString::from("http://127.0.0.1:7777"))),
        ("COVEN_PORT", Some(OsString::from("7778"))),
    ])
    .unwrap();

    assert_eq!(env.len(), 3);
    assert_eq!(
        env.get("COVEN_SOCKET").map(String::as_str),
        Some("/tmp/coven.sock")
    );
    assert_eq!(
        env.get("COVEN_URL").map(String::as_str),
        Some("http://127.0.0.1:7777")
    );
    assert_eq!(env.get("COVEN_PORT").map(String::as_str), Some("7778"));
}

#[test]
fn falls_back_to_root_when_home_is_missing() {
    assert_eq!(home_path(None), PathBuf::from("/"));
    assert_eq!(
        home_path(Some(OsString::from("/Users/tester"))),
        PathBuf::from("/Users/tester")
    );
}

#[cfg(unix)]
#[test]
fn rejects_non_unicode_coven_environment_values() {
    use std::os::unix::ffi::OsStringExt;

    assert!(coven_environment([("COVEN_SOCKET", Some(OsString::from_vec(vec![0xff])),)]).is_err());
}

#[cfg(unix)]
struct PermissionsGuard {
    path: PathBuf,
    original_mode: u32,
}

#[cfg(unix)]
impl PermissionsGuard {
    fn remove_execute_permissions(path: &Path) -> Self {
        let original_mode = fs::metadata(path).unwrap().permissions().mode();
        let mut restricted = fs::metadata(path).unwrap().permissions();
        restricted.set_mode(original_mode & !0o111);
        fs::set_permissions(path, restricted).unwrap();
        Self {
            path: path.to_path_buf(),
            original_mode,
        }
    }
}

#[cfg(unix)]
impl Drop for PermissionsGuard {
    fn drop(&mut self) {
        fs::set_permissions(&self.path, fs::Permissions::from_mode(self.original_mode)).unwrap();
    }
}

#[test]
fn resolves_socket_before_home_network_and_default_endpoints() {
    let mut env = HashMap::new();
    env.insert("COVEN_SOCKET".to_string(), "/tmp/explicit.sock".to_string());
    env.insert("COVEN_HOME".to_string(), "/tmp/coven-home".to_string());
    env.insert("COVEN_URL".to_string(), "http://127.0.0.1:7777".to_string());

    assert_eq!(
        resolve_endpoint(&env, Path::new("/Users/tester")).unwrap(),
        CovenEndpoint::Unix("/tmp/explicit.sock".into())
    );

    env.remove("COVEN_SOCKET");
    assert_eq!(
        resolve_endpoint(&env, Path::new("/Users/tester")).unwrap(),
        CovenEndpoint::Http("127.0.0.1:7777".parse().unwrap())
    );

    env.remove("COVEN_URL");
    env.insert("COVEN_PORT".to_string(), "7778".to_string());
    assert_eq!(
        resolve_endpoint(&env, Path::new("/Users/tester")).unwrap(),
        CovenEndpoint::Http("127.0.0.1:7778".parse().unwrap())
    );

    env.remove("COVEN_PORT");
    assert_eq!(
        resolve_endpoint(&env, Path::new("/Users/tester")).unwrap(),
        CovenEndpoint::Unix("/tmp/coven-home/coven.sock".into())
    );

    env.remove("COVEN_HOME");
    assert_eq!(
        resolve_endpoint(&env, Path::new("/Users/tester")).unwrap(),
        CovenEndpoint::Unix("/Users/tester/.coven/coven.sock".into())
    );
}

#[test]
fn accepts_only_safe_session_identifiers() {
    assert!(is_safe_session_id("release:fix_01.a-b"));

    for unsafe_id in ["", "has spaces", "$(touch /tmp/pwned)", &"a".repeat(129)] {
        assert!(!is_safe_session_id(unsafe_id));
    }
}

#[test]
fn rejects_non_loopback_coven_urls() {
    for url in ["http://192.0.2.10:7777", "http://127.0.0.2:7777"] {
        let mut env = HashMap::new();
        env.insert("COVEN_URL".to_string(), url.to_string());

        assert!(resolve_endpoint(&env, Path::new("/Users/tester")).is_err());
    }
}

#[test]
fn accepts_all_supported_loopback_coven_url_hosts() {
    for (url, expected) in [
        ("http://127.0.0.1:7001", "127.0.0.1:7001"),
        ("http://127.0.0.1:80", "127.0.0.1:80"),
        ("http://localhost:7002", "127.0.0.1:7002"),
        ("http://[::1]:7003", "[::1]:7003"),
    ] {
        let mut env = HashMap::new();
        env.insert("COVEN_URL".to_string(), url.to_string());
        assert_eq!(
            resolve_endpoint(&env, Path::new("/Users/tester")).unwrap(),
            CovenEndpoint::Http(expected.parse().unwrap())
        );
    }
}

#[test]
fn validates_raw_coven_url_authority_before_normalization() {
    for url in [
        "http://@127.0.0.1:7777",
        "http://user:password@127.0.0.1:7777",
        "http://2130706433:7777",
        "http://127.1:7777",
        "http://127.0.0.1",
        "http://127.0.0.1:7777/not-root",
        "http://127.0.0.1:7777?query=value",
        "http://127.0.0.1:7777#fragment",
    ] {
        let mut env = HashMap::new();
        env.insert("COVEN_URL".to_string(), url.to_string());

        assert!(resolve_endpoint(&env, Path::new("/Users/tester")).is_err());
    }
}

#[test]
fn rejects_zero_coven_port() {
    let mut env = HashMap::new();
    env.insert("COVEN_PORT".to_string(), "0".to_string());

    assert!(resolve_endpoint(&env, Path::new("/Users/tester")).is_err());
}

#[test]
fn rejects_zero_port_in_coven_url() {
    let mut env = HashMap::new();
    env.insert("COVEN_URL".to_string(), "http://127.0.0.1:0".to_string());

    assert!(resolve_endpoint(&env, Path::new("/Users/tester")).is_err());
}

#[test]
fn does_not_fall_back_to_coven_home_when_network_configuration_is_empty() {
    let mut env = HashMap::new();
    env.insert("COVEN_HOME".to_string(), "/tmp/coven-home".to_string());
    env.insert("COVEN_URL".to_string(), String::new());

    assert!(resolve_endpoint(&env, Path::new("/Users/tester")).is_err());
}

#[test]
fn serializes_the_command_response_in_camel_case() {
    let response = CovenSessionsResponse {
        status: "ok".to_string(),
        sessions: vec![CovenSessionSummary {
            id: "session".to_string(),
            project_root: "/project".to_string(),
            cwd: None,
            labels: vec!["source:psyche-build".to_string()],
            harness: None,
            model: None,
            current_task: None,
            input_tokens: None,
            output_tokens: None,
            title: None,
            status: Some("active".to_string()),
            created_at: None,
            updated_at: None,
            archived_at: None,
        }],
        message: None,
    };

    assert_eq!(
        serde_json::to_value(response).unwrap(),
        json!({
            "status": "ok",
            "sessions": [{
                "id": "session",
                "projectRoot": "/project",
                "cwd": null,
                "labels": ["source:psyche-build"],
                "harness": null,
                "model": null,
                "currentTask": null,
                "inputTokens": null,
                "outputTokens": null,
                "title": null,
                "status": "active",
                "createdAt": null,
                "updatedAt": null,
                "archivedAt": null
            }]
        })
    );
}

#[test]
fn defines_the_daemon_adapter_limits() {
    assert_eq!(EXCHANGE_TIMEOUT, Duration::from_secs(2));
    assert_eq!(MAX_RESPONSE_BYTES, 1024 * 1024);
    assert_eq!(STABLE_API_VERSION, "coven.daemon.v1");
}

#[test]
fn deserializes_project_scope_from_camel_case_command_fields() {
    let scope: CovenProjectScope = serde_json::from_value(json!({
        "projectRoot": "/project",
        "worktreeRoots": ["/worktree"]
    }))
    .unwrap();

    assert_eq!(scope.project_root, "/project");
    assert_eq!(scope.worktree_roots, vec!["/worktree"]);
}

#[test]
fn normalizes_list_and_object_envelopes() {
    let tree = TempTree::new("envelopes");
    let project = tree.directory("project");
    let requested = vec![project.clone()];
    let session = json!({ "id": "list-session", "projectRoot": project });

    for payload in [json!([session.clone()]), json!({ "sessions": [session] })] {
        let sessions = normalize_sessions(payload, &requested).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "list-session");
    }
}

#[test]
fn rejects_malformed_session_envelopes() {
    let tree = TempTree::new("malformed-envelope");
    let requested = vec![tree.directory("project")];

    assert!(normalize_sessions(json!({ "sessions": {} }), &requested).is_err());
    assert!(normalize_sessions(json!({ "notSessions": [] }), &requested).is_err());
}

#[test]
fn normalizes_camel_and_snake_case_session_fields() {
    let tree = TempTree::new("field-names");
    let project = tree.directory("project");
    let requested = vec![project.clone()];
    let payload = json!({
        "sessions": [
            {
                "id": "camel",
                "projectRoot": project,
                "cwd": "  ",
                "labels": ["source:psyche-build"],
                "harness": "  codex  ",
                "model": "  claude-sonnet  ",
                "currentTask": "  review tests  ",
                "inputTokens": 11,
                "outputTokens": 7,
                "title": "  title  ",
                "status": "  active  ",
                "createdAt": "  c1  ",
                "updatedAt": "  u1  ",
                "archivedAt": "  a1  "
            },
            {
                "id": "snake",
                "project_root": project,
                "labels": ["source:psyche-build"],
                "model": "gpt-5.5",
                "current_task": "answer follow-up",
                "input_tokens": 22,
                "output_tokens": 9,
                "created_at": "c2",
                "updated_at": "u2",
                "archived_at": "a2"
            },
            {
                "id": "invalid-tokens",
                "projectRoot": project,
                "inputTokens": "99",
                "outputTokens": -1
            }
        ]
    });

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 3);
    assert_eq!(sessions[0].labels, vec!["source:psyche-build"]);
    assert_eq!(sessions[0].harness.as_deref(), Some("codex"));
    assert_eq!(sessions[0].model.as_deref(), Some("claude-sonnet"));
    assert_eq!(sessions[0].current_task.as_deref(), Some("review tests"));
    assert_eq!(sessions[0].input_tokens, Some(11));
    assert_eq!(sessions[0].output_tokens, Some(7));
    assert_eq!(sessions[0].title.as_deref(), Some("title"));
    assert_eq!(sessions[0].status.as_deref(), Some("active"));
    assert_eq!(sessions[0].created_at.as_deref(), Some("c1"));
    assert_eq!(sessions[0].updated_at.as_deref(), Some("u1"));
    assert_eq!(sessions[0].archived_at.as_deref(), Some("a1"));
    assert_eq!(sessions[0].cwd, None);
    assert_eq!(sessions[1].labels, vec!["source:psyche-build"]);
    assert_eq!(sessions[1].model.as_deref(), Some("gpt-5.5"));
    assert_eq!(
        sessions[1].current_task.as_deref(),
        Some("answer follow-up")
    );
    assert_eq!(sessions[1].input_tokens, Some(22));
    assert_eq!(sessions[1].output_tokens, Some(9));
    assert_eq!(sessions[1].created_at.as_deref(), Some("c2"));
    assert_eq!(sessions[1].updated_at.as_deref(), Some("u2"));
    assert_eq!(sessions[1].archived_at.as_deref(), Some("a2"));
    assert_eq!(sessions[2].id, "invalid-tokens");
    assert_eq!(sessions[2].input_tokens, None);
    assert_eq!(sessions[2].output_tokens, None);
}

#[test]
fn accepts_token_metadata_at_javascript_safe_integer_boundary() {
    let tree = TempTree::new("max-safe-tokens");
    let project = tree.directory("project");
    let requested = vec![project.clone()];
    let payload = json!([{
        "id": "max-safe",
        "projectRoot": project,
        "inputTokens": MAX_JAVASCRIPT_SAFE_INTEGER_U64,
        "outputTokens": MAX_JAVASCRIPT_SAFE_INTEGER_U64,
    }]);

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(
        sessions[0].input_tokens,
        Some(MAX_JAVASCRIPT_SAFE_INTEGER_U64)
    );
    assert_eq!(
        sessions[0].output_tokens,
        Some(MAX_JAVASCRIPT_SAFE_INTEGER_U64)
    );
}

#[test]
fn omits_token_metadata_past_javascript_safe_integer_boundary() {
    let tree = TempTree::new("unsafe-tokens");
    let project = tree.directory("project");
    let requested = vec![project.clone()];
    let payload = json!([{
        "id": "unsafe-tokens",
        "projectRoot": project,
        "inputTokens": MAX_JAVASCRIPT_SAFE_INTEGER_U64 + 1,
        "outputTokens": MAX_JAVASCRIPT_SAFE_INTEGER_U64 + 1,
    }]);

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "unsafe-tokens");
    assert_eq!(sessions[0].input_tokens, None);
    assert_eq!(sessions[0].output_tokens, None);
}

#[test]
fn normalizes_missing_session_labels_to_an_empty_list() {
    let tree = TempTree::new("missing-labels");
    let project = tree.directory("project");
    let requested = vec![project.clone()];
    let payload = json!([{ "id": "legacy", "projectRoot": project }]);

    let sessions = normalize_sessions(payload, &requested).unwrap();

    assert_eq!(sessions.len(), 1);
    assert!(sessions[0].labels.is_empty());
}

#[test]
fn normalizes_label_boundaries_and_preserves_request_order() {
    let tree = TempTree::new("label-boundaries");
    let project = tree.directory("project");
    let requested = vec![project.clone()];
    let mut labels = vec!["a._:-Z9".to_string(), "x".repeat(64)];
    labels.extend((2..16).map(|index| format!("label-{index}")));
    let payload = json!([{
        "id": "boundaries",
        "projectRoot": project,
        "labels": labels
    }]);

    let sessions = normalize_sessions(payload, &requested).unwrap();

    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].labels, labels);
}

#[test]
fn normalizes_by_dropping_sessions_with_malformed_labels() {
    let tree = TempTree::new("malformed-labels");
    let project = tree.directory("project");
    let requested = vec![project.clone()];
    let malformed = [
        ("non-array", json!("source:psyche-build")),
        ("non-string", json!(["valid", 1])),
        (
            "too-many",
            Value::Array(
                (0..17)
                    .map(|index| json!(format!("label-{index}")))
                    .collect(),
            ),
        ),
        ("duplicate", json!(["duplicate", "duplicate"])),
        ("empty", json!([""])),
        ("too-long", json!(["x".repeat(65)])),
        ("non-ascii", json!(["café"])),
        ("illegal-space", json!(["has space"])),
    ];

    for (case, labels) in malformed {
        let payload = json!([{
            "id": case,
            "projectRoot": project,
            "labels": labels
        }]);

        let sessions = normalize_sessions(payload, &requested).unwrap();

        assert!(sessions.is_empty(), "accepted malformed {case} labels");
    }
}

#[test]
fn ignores_missing_and_non_directory_requested_roots() {
    let tree = TempTree::new("invalid-roots");
    let valid = tree.directory("valid");
    let missing = tree.root.join("missing");
    let file = tree.root.join("not-a-directory");
    fs::write(&file, "not a directory").unwrap();
    let requested = vec![missing, file, valid.clone()];
    let payload = json!([{ "id": "valid", "projectRoot": valid }]);

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "valid");
}

#[cfg(unix)]
#[test]
fn ignores_unreadable_requested_roots_without_losing_valid_siblings() {
    let tree = TempTree::new("unreadable-root");
    let valid = tree.directory("valid");
    let inaccessible_parent = tree.directory("inaccessible");
    let unreadable = inaccessible_parent.join("project");
    fs::create_dir_all(&unreadable).unwrap();
    let permissions = PermissionsGuard::remove_execute_permissions(&inaccessible_parent);

    assert!(unreadable.canonicalize().is_err());
    let requested = vec![unreadable, valid.clone()];
    let payload = json!([{ "id": "valid", "projectRoot": valid }]);

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "valid");

    drop(permissions);
}

#[test]
fn scopes_sessions_by_exact_canonical_project_root() {
    let tree = TempTree::new("sibling-roots");
    let app = tree.directory("app");
    let application = tree.directory("application");
    let requested = vec![app.clone()];
    let payload = json!([
        { "id": "app", "projectRoot": app },
        { "id": "application", "projectRoot": application }
    ]);

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "app");
}

#[test]
fn keeps_only_cwds_within_requested_project_or_worktree_roots() {
    let tree = TempTree::new("cwd-scope");
    let project = tree.directory("project");
    let inside = tree.directory("project/inside");
    let linked_worktree = tree.directory("external-worktree");
    let outside = tree.directory("outside");
    let requested = vec![project.clone(), linked_worktree.clone()];
    let project_scopes = vec![CovenProjectScope {
        project_root: project.to_string_lossy().into_owned(),
        worktree_roots: vec![linked_worktree.to_string_lossy().into_owned()],
    }];
    let payload = json!([
        { "id": "inside", "projectRoot": project, "cwd": inside },
        { "id": "linked", "projectRoot": project, "cwd": linked_worktree },
        { "id": "outside", "projectRoot": project, "cwd": outside }
    ]);

    let sessions = normalize_sessions_with_scopes(payload, &requested, &project_scopes).unwrap();
    assert_eq!(
        sessions
            .iter()
            .map(|session| session.id.as_str())
            .collect::<Vec<_>>(),
        vec!["inside", "linked"],
    );
    assert_eq!(
        sessions[0].cwd.as_deref(),
        Some(inside.canonicalize().unwrap().to_string_lossy().as_ref())
    );
    assert_eq!(
        sessions[1].cwd.as_deref(),
        Some(
            linked_worktree
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .as_ref()
        )
    );
}

#[test]
fn maps_worktree_rooted_sessions_back_to_the_owning_project() {
    let tree = TempTree::new("worktree-rooted-session");
    let project = tree.directory("project");
    let linked_worktree = tree.directory("external-worktree");
    let nested = tree.directory("external-worktree/nested");
    let requested = vec![project.clone(), linked_worktree.clone()];
    let project_scopes = vec![CovenProjectScope {
        project_root: project.to_string_lossy().into_owned(),
        worktree_roots: vec![linked_worktree.to_string_lossy().into_owned()],
    }];
    let payload = json!([{
        "id": "linked-root",
        "projectRoot": linked_worktree,
        "cwd": nested
    }]);

    let sessions = normalize_sessions_with_scopes(payload, &requested, &project_scopes).unwrap();

    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "linked-root");
    assert_eq!(sessions[0].project_root, project.to_string_lossy().as_ref());
    assert_eq!(
        sessions[0].cwd.as_deref(),
        Some(nested.canonicalize().unwrap().to_string_lossy().as_ref())
    );
}

#[test]
fn legacy_flat_roots_preserve_union_cwd_authorization() {
    let tree = TempTree::new("legacy-flat-cwd");
    let project = tree.directory("project");
    let linked_worktree = tree.directory("linked-worktree");
    let requested = vec![project.clone(), linked_worktree.clone()];
    let payload = json!([
        { "id": "legacy-linked", "projectRoot": project, "cwd": linked_worktree }
    ]);

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "legacy-linked");
    assert_eq!(
        sessions[0].cwd.as_deref(),
        Some(
            linked_worktree
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .as_ref()
        )
    );
}

#[test]
fn rejects_a_cwd_owned_by_another_requested_project() {
    let tree = TempTree::new("cross-project-cwd");
    let first = tree.directory("first");
    let first_worktree = tree.directory("first-worktree");
    let second = tree.directory("second");
    let requested = vec![
        CovenProjectScope {
            project_root: first.to_string_lossy().into_owned(),
            worktree_roots: vec![first_worktree.to_string_lossy().into_owned()],
        },
        CovenProjectScope {
            project_root: second.to_string_lossy().into_owned(),
            worktree_roots: vec![],
        },
    ];
    let roots = vec![first, first_worktree.clone(), second.clone()];
    let payload = json!([
        { "id": "wrong-owner", "projectRoot": second, "cwd": first_worktree }
    ]);

    let sessions = normalize_sessions_with_scopes(payload, &roots, &requested).unwrap();
    assert!(sessions.is_empty());
}

#[test]
fn returns_canonical_owned_cwd_for_aliases() {
    let tree = TempTree::new("canonical-cwd");
    let project = tree.directory("project");
    let cwd = tree.directory("project/worktree");
    let cwd_alias = cwd.join("..").join("worktree");
    let requested = vec![CovenProjectScope {
        project_root: project.to_string_lossy().into_owned(),
        worktree_roots: vec![],
    }];
    let roots = vec![project.clone()];
    let payload = json!([
        { "id": "canonical", "projectRoot": project, "cwd": cwd_alias }
    ]);

    let sessions = normalize_sessions_with_scopes(payload, &roots, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(
        sessions[0].cwd.as_deref(),
        Some(cwd.canonicalize().unwrap().to_string_lossy().as_ref())
    );
}

#[test]
fn drops_invalid_items_without_losing_valid_siblings() {
    let tree = TempTree::new("invalid-item");
    let project = tree.directory("project");
    let requested = vec![project.clone()];
    let payload = json!([
        { "id": "invalid id", "projectRoot": project },
        { "id": "valid", "projectRoot": project }
    ]);

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "valid");
}

#[test]
fn deduplicates_requested_roots_by_canonical_path() {
    let tree = TempTree::new("duplicate-root");
    let project = tree.directory("project");
    let alternate_spelling = project.join("..").join("project");
    let requested = vec![project.clone(), alternate_spelling];
    let payload = json!([{ "id": "session", "projectRoot": project }]);

    let sessions = normalize_sessions(payload, &requested).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].project_root, project.to_string_lossy().as_ref());
}

#[test]
fn parses_content_length_json_responses() {
    let response = b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";

    assert_eq!(parse_http_response(response).unwrap(), b"{\"ok\":true}");
}

#[test]
fn parses_chunked_json_responses_with_extensions() {
    let response = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4 ; part = one\r\n{\"ok\r\n7\r\n\":true}\r\n0\r\nChecksum: ignored\r\n\r\n";

    assert_eq!(parse_http_response(response).unwrap(), b"{\"ok\":true}");
}

#[test]
fn parses_chunk_extensions_with_quoted_semicolons() {
    let response =
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4;note=\"a;b\"\r\ntest\r\n0\r\n\r\n";

    assert_eq!(parse_http_response(response).unwrap(), b"test");
}

#[test]
fn parses_header_names_case_insensitively() {
    let response = b"HTTP/1.1 204 No Content\r\ncOnTeNt-LeNgTh: 0\r\n\r\n";

    assert_eq!(parse_http_response(response).unwrap(), b"");
}

#[test]
fn rejects_incomplete_and_extra_fixed_bodies() {
    for response in [
        b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n1234".as_slice(),
        b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n12345".as_slice(),
    ] {
        assert_eq!(
            parse_http_response(response),
            Err(HttpResponseError::Malformed)
        );
    }
}

#[test]
fn rejects_invalid_chunk_sizes_terminators_and_trailers() {
    for response in [
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nnope\r\n".as_slice(),
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx!\r\n0\r\n\r\n".as_slice(),
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nTrailer: open\r\n".as_slice(),
    ] {
        assert_eq!(
            parse_http_response(response),
            Err(HttpResponseError::Malformed)
        );
    }
}

#[test]
fn rejects_non_success_status_without_retaining_the_body() {
    let response = b"HTTP/1.1 503 Unavailable\r\nContent-Length: 21\r\n\r\nsensitive daemon data";

    assert_eq!(
        parse_http_response(response),
        Err(HttpResponseError::Status(503))
    );
}

#[test]
fn rejects_responses_without_a_complete_header_block() {
    assert_eq!(
        parse_http_response(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n"),
        Err(HttpResponseError::Malformed)
    );
}

#[test]
fn rejects_conflicting_lengths_and_transfer_encodings() {
    for response in [
        b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nx".as_slice(),
        b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\nx".as_slice(),
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\nx".as_slice(),
    ] {
        assert_eq!(
            parse_http_response(response),
            Err(HttpResponseError::Malformed)
        );
    }
}

#[test]
fn enforces_raw_and_decoded_response_limits() {
    let raw = vec![b'x'; MAX_RESPONSE_BYTES + 1];
    assert_eq!(parse_http_response(&raw), Err(HttpResponseError::TooLarge));

    let mut chunked = format!("{:x}\r\n", MAX_RESPONSE_BYTES + 1).into_bytes();
    chunked.extend(vec![b'x'; MAX_RESPONSE_BYTES + 1]);
    chunked.extend_from_slice(b"\r\n0\r\n\r\n");
    assert_eq!(
        decode_chunked_body(&chunked),
        Err(HttpResponseError::TooLarge)
    );
}

#[test]
fn accepts_connection_close_bodies_without_length_headers() {
    let response = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n[]";

    assert_eq!(parse_http_response(response).unwrap(), b"[]");
}

#[cfg(unix)]
#[test]
fn loads_sessions_over_unix_and_sends_exact_paths() {
    let tree = TempTree::new("unix-transport");
    let project = tree.directory("project");
    let socket = TempSocket::new("round-trip");
    let sessions = serde_json::to_vec(&json!({
        "sessions": [{
            "id": "unix-session",
            "projectRoot": project,
            "title": "  Native session  "
        }]
    }))
    .unwrap();
    let server = spawn_unix_server(
        &socket.path,
        vec![
            http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
            http_json(&sessions),
        ],
    );

    let response = load_coven_sessions(&CovenEndpoint::Unix(socket.path.clone()), &[project]);
    let health_request = server.recv_request();
    let sessions_request = server.recv_request();
    server.finish();

    assert_eq!(response.status, "ready");
    assert_eq!(response.sessions.len(), 1);
    assert_eq!(response.sessions[0].id, "unix-session");
    assert_eq!(
        response.sessions[0].title.as_deref(),
        Some("Native session")
    );
    assert_eq!(response.message, None);
    assert_eq!(health_request, expected_request("GET", "/api/v1/health"));
    assert_eq!(
        sessions_request,
        expected_request("GET", "/api/v1/sessions")
    );
}

#[test]
fn loads_sessions_over_loopback_tcp_and_sends_exact_paths() {
    let tree = TempTree::new("tcp-transport");
    let project = tree.directory("project");
    let other = tree.directory("other");
    let sessions = serde_json::to_vec(&json!([
        { "id": "tcp-session", "projectRoot": project, "status": " active " },
        { "id": "out-of-scope", "projectRoot": other }
    ]))
    .unwrap();
    let (endpoint, server) = spawn_tcp_server(vec![
        http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
        http_json(&sessions),
    ]);

    let response = load_coven_sessions(&endpoint, &[project.clone()]);
    let health_request = server.recv_request();
    let sessions_request = server.recv_request();
    server.finish();

    assert_eq!(response.status, "ready");
    assert_eq!(response.sessions.len(), 1);
    assert_eq!(response.sessions[0].id, "tcp-session");
    assert_eq!(response.sessions[0].project_root, project.to_string_lossy());
    assert_eq!(response.sessions[0].status.as_deref(), Some("active"));
    assert_eq!(response.message, None);
    assert_eq!(health_request, expected_request("GET", "/api/v1/health"));
    assert_eq!(
        sessions_request,
        expected_request("GET", "/api/v1/sessions")
    );
}

#[test]
fn kills_a_session_over_loopback_tcp_with_exact_requests() {
    let (endpoint, server) = spawn_tcp_server(vec![
        http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
        http_json(b"{}"),
    ]);

    let result = try_kill_coven_session(&endpoint, "release:fix_01.a-b");
    let health_request = server.recv_request();
    let kill_request = server.recv_request();
    server.finish();

    assert_eq!(result, Ok(()));
    assert_eq!(health_request, expected_request("GET", "/api/v1/health"));
    assert_eq!(
        kill_request,
        expected_request("POST", "/api/v1/sessions/release:fix_01.a-b/kill")
    );
}

#[cfg(unix)]
#[test]
fn kills_a_session_over_unix_with_exact_requests() {
    let socket = TempSocket::new("kill-round-trip");
    let server = spawn_unix_server(
        &socket.path,
        vec![
            http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
            http_json(b"{}"),
        ],
    );
    let endpoint = CovenEndpoint::Unix(socket.path.clone());

    let result = try_kill_coven_session(&endpoint, "release:fix_01.a-b");
    let health_request = server.recv_request();
    let kill_request = server.recv_request();
    server.finish();

    assert_eq!(result, Ok(()));
    assert_eq!(health_request, expected_request("GET", "/api/v1/health"));
    assert_eq!(
        kill_request,
        expected_request("POST", "/api/v1/sessions/release:fix_01.a-b/kill")
    );
}

#[test]
fn rejects_an_unsafe_kill_id_before_connecting() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = CovenEndpoint::Http(listener.local_addr().unwrap());

    assert_eq!(
        try_kill_coven_session(&endpoint, "../foreign"),
        Err(CovenAdapterError::Failed)
    );
    assert!(matches!(listener.accept(), Err(error) if error.kind() == io::ErrorKind::WouldBlock));
}

#[test]
fn maps_kill_adapter_errors_to_operator_messages() {
    assert_eq!(
        adapter_error_message(CovenAdapterError::Unavailable),
        UNAVAILABLE_MESSAGE
    );
    assert_eq!(
        adapter_error_message(CovenAdapterError::Incompatible),
        INCOMPATIBLE_MESSAGE
    );
    assert_eq!(
        adapter_error_message(CovenAdapterError::Failed),
        "Coven session could not be stopped"
    );
}

#[test]
fn accepted_fake_tcp_streams_use_bounded_blocking_io() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (_shutdown_tx, shutdown_rx) = mpsc::channel();
    let mut stream = accept_tcp_connection(&listener, &shutdown_rx)
        .unwrap()
        .unwrap();
    configure_fake_tcp_stream(&stream).unwrap();
    let (started_tx, started_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let reader = thread::spawn(move || {
        started_tx.send(()).unwrap();
        let mut byte = [0];
        done_tx.send(stream.read_exact(&mut byte)).unwrap();
        // Hand the stream back instead of closing it here. Closing it as
        // soon as the byte is read races the client's shutdown below,
        // which macOS then refuses with "Socket is not connected".
        (byte, stream)
    });

    started_rx
        .recv_timeout(FAKE_SERVER_REQUEST_TIMEOUT)
        .unwrap();
    assert!(matches!(
        done_rx.recv_timeout(Duration::from_millis(100)),
        Err(RecvTimeoutError::Timeout)
    ));
    client.write_all(b"x").unwrap();
    client.shutdown(Shutdown::Write).unwrap();
    assert!(done_rx
        .recv_timeout(FAKE_SERVER_REQUEST_TIMEOUT)
        .unwrap()
        .is_ok());
    let (byte, _stream) = reader.join().unwrap();
    assert_eq!(byte, *b"x");
}

#[cfg(unix)]
#[test]
fn accepted_fake_unix_streams_use_bounded_blocking_io() {
    let socket = TempSocket::new("blocking-io");
    let listener = UnixListener::bind(&socket.path).unwrap();
    listener.set_nonblocking(true).unwrap();
    let mut client = UnixStream::connect(&socket.path).unwrap();
    let (_shutdown_tx, shutdown_rx) = mpsc::channel();
    let mut stream = accept_unix_connection(&listener, &shutdown_rx)
        .unwrap()
        .unwrap();
    configure_fake_unix_stream(&stream).unwrap();
    let (started_tx, started_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let reader = thread::spawn(move || {
        started_tx.send(()).unwrap();
        let mut byte = [0];
        done_tx.send(stream.read_exact(&mut byte)).unwrap();
        // Hand the stream back instead of closing it here. Closing it as
        // soon as the byte is read races the client's shutdown below,
        // which macOS then refuses with "Socket is not connected".
        (byte, stream)
    });

    started_rx
        .recv_timeout(FAKE_SERVER_REQUEST_TIMEOUT)
        .unwrap();
    assert!(matches!(
        done_rx.recv_timeout(Duration::from_millis(100)),
        Err(RecvTimeoutError::Timeout)
    ));
    client.write_all(b"x").unwrap();
    client.shutdown(Shutdown::Write).unwrap();
    assert!(done_rx
        .recv_timeout(FAKE_SERVER_REQUEST_TIMEOUT)
        .unwrap()
        .is_ok());
    let (byte, _stream) = reader.join().unwrap();
    assert_eq!(byte, *b"x");
}

#[cfg(unix)]
#[test]
fn maps_a_missing_unix_socket_to_unavailable() {
    let socket = TempSocket::new("missing");
    let response = load_coven_sessions(&CovenEndpoint::Unix(socket.path.clone()), &[]);

    assert_adapter_state(
        &response,
        "unavailable",
        Some("Coven daemon is not running; run `coven daemon start`"),
    );
}

#[test]
fn unavailable_tcp_fixture_reserves_its_port() {
    let socket = unavailable_tcp_socket();
    let address = socket.local_addr().unwrap();

    assert_eq!(
        TcpListener::bind(address).unwrap_err().kind(),
        io::ErrorKind::AddrInUse
    );
}

#[test]
fn refused_tcp_connections_are_classified_as_unavailable() {
    assert_eq!(
        categorize_io_error(&io::Error::from(io::ErrorKind::ConnectionRefused), false),
        CovenAdapterError::Unavailable
    );
}

#[test]
fn maps_an_unavailable_tcp_endpoint_to_unavailable() {
    let socket = unavailable_tcp_socket();
    let endpoint = CovenEndpoint::Http(socket.local_addr().unwrap());

    let response = load_coven_sessions(&endpoint, &[]);

    assert_adapter_state(
        &response,
        "unavailable",
        Some("Coven daemon is not running; run `coven daemon start`"),
    );
}

#[test]
fn bounds_daemon_read_timeouts_and_maps_them_to_unavailable() {
    let (endpoint, server) = spawn_stalling_tcp_server();

    let started = Instant::now();
    let response = load_coven_sessions(&endpoint, &[]);
    let elapsed = started.elapsed();
    let request = server.recv_request();
    server.cancel();

    assert!(elapsed < Duration::from_secs(5), "timeout took {elapsed:?}");
    assert_eq!(request, expected_request("GET", "/api/v1/health"));
    assert_adapter_state(
        &response,
        "unavailable",
        Some("Coven daemon is not running; run `coven daemon start`"),
    );
}

#[test]
fn enforces_wall_clock_deadline_against_slow_drip_responses() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = CovenEndpoint::Http(listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        configure_fake_tcp_stream(&stream).unwrap();
        let mut request = Vec::new();
        stream.read_to_end(&mut request).unwrap();
        assert_eq!(request, expected_request("GET", "/api/v1/health"));

        let response = http_json(br#"{"apiVersion":"coven.daemon.v1"}"#);
        for byte in response {
            match stream.write_all(&[byte]) {
                Ok(()) => thread::sleep(Duration::from_millis(100)),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset
                    ) =>
                {
                    break;
                }
                Err(error) => panic!("slow-drip server write failed: {error}"),
            }
        }
    });

    let started = Instant::now();
    let result = request_endpoint(
        &endpoint,
        HttpMethod::Get,
        "/api/v1/health",
        Instant::now() + EXCHANGE_TIMEOUT,
    );
    let elapsed = started.elapsed();
    server.join().unwrap();

    assert_eq!(result, Err(CovenAdapterError::Unavailable));
    assert!(
        elapsed < Duration::from_secs(3),
        "wall-clock deadline took {elapsed:?}"
    );
}

#[test]
fn rejects_non_loopback_tcp_endpoints_at_request_time() {
    let response = load_coven_sessions(
        &CovenEndpoint::Http("192.0.2.10:7777".parse().unwrap()),
        &[],
    );

    assert_adapter_state(
        &response,
        "error",
        Some("Coven sessions could not be loaded"),
    );
}

#[test]
fn maps_an_incompatible_health_version_without_requesting_sessions() {
    let (endpoint, server) =
        spawn_tcp_server(vec![http_json(br#"{"apiVersion":"coven.daemon.v2"}"#)]);

    let response = load_coven_sessions(&endpoint, &[]);
    let health_request = server.recv_request();
    server.finish();

    assert_adapter_state(
        &response,
        "incompatible",
        Some("Coven daemon API update required"),
    );
    assert_eq!(health_request, expected_request("GET", "/api/v1/health"));
}

#[test]
fn strict_fake_server_finish_rejects_an_unconsumed_script() {
    let (endpoint, server) = spawn_tcp_server(vec![
        http_json(br#"{"apiVersion":"coven.daemon.v2"}"#),
        http_json(br#"{"sessions":[]}"#),
    ]);
    let started = Instant::now();

    let response = load_coven_sessions(&endpoint, &[]);
    let request = server.recv_request();
    let finish = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| server.finish()));

    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(finish.is_err());
    assert_adapter_state(
        &response,
        "incompatible",
        Some("Coven daemon API update required"),
    );
    assert_eq!(request, expected_request("GET", "/api/v1/health"));
}

#[test]
fn explicit_fake_server_cancel_allows_an_intentionally_skipped_exchange() {
    let (endpoint, server) = spawn_tcp_server(vec![
        http_json(br#"{"apiVersion":"coven.daemon.v2"}"#),
        http_json(br#"{"sessions":[]}"#),
    ]);
    let started = Instant::now();

    let response = load_coven_sessions(&endpoint, &[]);
    let request = server.recv_request();
    server.cancel();

    assert!(started.elapsed() < Duration::from_secs(1));
    assert_adapter_state(
        &response,
        "incompatible",
        Some("Coven daemon API update required"),
    );
    assert_eq!(request, expected_request("GET", "/api/v1/health"));
}

#[test]
fn maps_malformed_health_json_to_error() {
    let (endpoint, server) = spawn_tcp_server(vec![http_json(b"{")]);

    let response = load_coven_sessions(&endpoint, &[]);
    assert_server_requests(&server, &["/api/v1/health"]);
    server.finish();

    assert_adapter_state(
        &response,
        "error",
        Some("Coven sessions could not be loaded"),
    );
}

#[test]
fn maps_malformed_sessions_json_and_envelopes_to_error() {
    for sessions in [b"{".as_slice(), br#"{"sessions":{}}"#.as_slice()] {
        let (endpoint, server) = spawn_tcp_server(vec![
            http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
            http_json(sessions),
        ]);

        let response = load_coven_sessions(&endpoint, &[]);
        assert_server_requests(&server, &["/api/v1/health", "/api/v1/sessions"]);
        server.finish();

        assert_adapter_state(
            &response,
            "error",
            Some("Coven sessions could not be loaded"),
        );
    }
}

#[test]
fn maps_malformed_http_on_health_or_sessions_to_error() {
    for (responses, expected_paths) in [
        (vec![b"not http".to_vec()], vec!["/api/v1/health"]),
        (
            vec![
                http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n".to_vec(),
            ],
            vec!["/api/v1/health", "/api/v1/sessions"],
        ),
    ] {
        let (endpoint, server) = spawn_tcp_server(responses);

        let response = load_coven_sessions(&endpoint, &[]);
        assert_server_requests(&server, &expected_paths);
        server.finish();

        assert_adapter_state(
            &response,
            "error",
            Some("Coven sessions could not be loaded"),
        );
    }
}

#[test]
fn maps_non_success_health_or_sessions_responses_to_error() {
    let denied = b"HTTP/1.1 503 Unavailable\r\nContent-Length: 6\r\n\r\nsecret".to_vec();
    for (responses, expected_paths) in [
        (vec![denied.clone()], vec!["/api/v1/health"]),
        (
            vec![
                http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
                denied.clone(),
            ],
            vec!["/api/v1/health", "/api/v1/sessions"],
        ),
    ] {
        let (endpoint, server) = spawn_tcp_server(responses);

        let response = load_coven_sessions(&endpoint, &[]);
        assert_server_requests(&server, &expected_paths);
        server.finish();

        assert_adapter_state(
            &response,
            "error",
            Some("Coven sessions could not be loaded"),
        );
    }
}

#[test]
fn a_successful_call_after_failure_has_no_stale_failure_state() {
    let socket = unavailable_tcp_socket();
    let failed_endpoint = CovenEndpoint::Http(socket.local_addr().unwrap());
    let failed = load_coven_sessions(&failed_endpoint, &[]);
    assert_eq!(failed.status, "unavailable");

    let (endpoint, server) = spawn_tcp_server(vec![
        http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
        http_json(br#"{"sessions":[]}"#),
    ]);
    let recovered = load_coven_sessions(&endpoint, &[]);
    assert_server_requests(&server, &["/api/v1/health", "/api/v1/sessions"]);
    server.finish();

    assert_eq!(recovered.status, "ready");
    assert!(recovered.sessions.is_empty());
    assert_eq!(recovered.message, None);
}

fn http_status_json(status: u16, reason: &str, body: &[u8]) -> Vec<u8> {
    let mut response = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            body.len()
        )
        .into_bytes();
    response.extend_from_slice(body);
    response
}

fn launch_fixture() -> CovenLaunchRequest {
    CovenLaunchRequest {
        project_root: "/repo/project".to_string(),
        cwd: Some("/repo/project/worktree".to_string()),
        harness: "codex".to_string(),
        prompt: "Fix the failing tests".to_string(),
        title: Some("Codex CLI".to_string()),
    }
}

fn validate_launch_request_with_project_roots(
    request: CovenLaunchRequest,
    project_roots: &[PathBuf],
) -> Result<CovenLaunchRequest, String> {
    super::validate_launch_request(request, project_roots)
}

fn validate_launch_request(request: CovenLaunchRequest) -> Result<CovenLaunchRequest, String> {
    let project_root = super::super::canonical_project_root(&request.project_root)?;
    super::validate_launch_request(request, &[project_root])
}

fn launch_with_authority_for_test(
    authority: &super::super::NativeProjectAuthority,
    endpoint: &CovenEndpoint,
    request: CovenLaunchRequest,
) -> Result<CovenLaunchResponse, CovenAdapterError> {
    let requested_project_root = PathBuf::from(&request.project_root);
    let roots = authority.open_project_roots();
    let request =
        super::validate_launch_request(request, &roots).map_err(|_| CovenAdapterError::Failed)?;
    let _submission_lease = authority
        .claim_submission(&requested_project_root)
        .map_err(|_| CovenAdapterError::Failed)?;
    try_launch_coven_session(endpoint, &request)
}

fn revoke_authority_for_test(
    authority: &super::super::NativeProjectAuthority,
    root: &Path,
) -> Result<bool, String> {
    authority.revoke_native_open(root)
}

fn spawn_health_gated_launch_server() -> (
    CovenEndpoint,
    Receiver<()>,
    Sender<()>,
    Receiver<Vec<u8>>,
    JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = CovenEndpoint::Http(listener.local_addr().unwrap());
    let (health_seen_tx, health_seen_rx) = mpsc::channel();
    let (release_health_tx, release_health_rx) = mpsc::channel();
    let (post_tx, post_rx) = mpsc::channel();
    let handle = thread::spawn(move || {
        let (mut health, _) = listener.accept().unwrap();
        let mut health_request = Vec::new();
        health.read_to_end(&mut health_request).unwrap();
        assert_eq!(health_request, expected_request("GET", "/api/v1/health"));
        health_seen_tx.send(()).unwrap();
        release_health_rx.recv().unwrap();
        health
            .write_all(&http_json(br#"{"apiVersion":"coven.daemon.v1"}"#))
            .unwrap();
        health.shutdown(Shutdown::Write).unwrap();

        let (mut post, _) = listener.accept().unwrap();
        let mut post_request = Vec::new();
        post.read_to_end(&mut post_request).unwrap();
        post_tx.send(post_request).unwrap();
        post.write_all(&http_status_json(
            201,
            "Created",
            br#"{"id":"12345678-1234-4abc-8def-1234567890ab","harness":"codex"}"#,
        ))
        .unwrap();
        post.shutdown(Shutdown::Write).unwrap();
    });
    (endpoint, health_seen_rx, release_health_tx, post_rx, handle)
}

fn expected_launch_request(body: &[u8]) -> Vec<u8> {
    let mut request = format!(
            "POST /api/v1/sessions HTTP/1.1\r\nHost: coven\r\nAccept: application/json\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
    request.extend_from_slice(body);
    request
}

#[test]
fn launch_request_bodies_carry_the_prompt_without_a_prompt_title() {
    let body = launch_request_body(&launch_fixture()).unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["projectRoot"], "/repo/project");
    assert_eq!(value["cwd"], "/repo/project/worktree");
    assert_eq!(value["harness"], "codex");
    assert_eq!(value["prompt"], "Fix the failing tests");
    assert_eq!(value["title"], "Codex CLI");

    let mut untitled = launch_fixture();
    untitled.title = Some("   ".to_string());
    let body = launch_request_body(&untitled).unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["title"], "Coven codex");
}

#[test]
fn launch_request_validation_normalizes_the_prompt_before_serialization() {
    let tree = TempTree::new("launch-prompt-normalization");
    let project = tree.directory("project");
    let mut request = launch_fixture();
    request.project_root = project.to_string_lossy().into_owned();
    request.cwd = Some(project.to_string_lossy().into_owned());
    request.prompt = "  Fix the failing tests \n".to_string();

    let request = validate_launch_request(request).unwrap();
    let body = launch_request_body(&request).unwrap();
    let value: Value = serde_json::from_slice(&body).unwrap();

    assert_eq!(value["prompt"], "Fix the failing tests");
}

#[test]
fn launch_request_validation_rejects_unbounded_input() {
    let tree = TempTree::new("launch-validation");
    let project = tree.directory("project");
    let worktree = tree.directory("project/worktree");
    let mut valid = launch_fixture();
    valid.project_root = project.to_string_lossy().into_owned();
    valid.cwd = Some(worktree.to_string_lossy().into_owned());
    assert!(validate_launch_request(valid).is_ok());

    let mut request = launch_fixture();
    request.prompt = "   ".to_string();
    assert!(validate_launch_request(request).is_err());

    let mut request = launch_fixture();
    request.prompt = "x".repeat(MAX_PROMPT_CHARS + 1);
    assert!(validate_launch_request(request).is_err());

    let mut request = launch_fixture();
    request.prompt = "bad\0prompt".to_string();
    assert!(validate_launch_request(request).is_err());

    let mut request = launch_fixture();
    request.harness = "Codex".to_string();
    assert!(validate_launch_request(request).is_err());

    let mut request = launch_fixture();
    request.project_root = String::new();
    assert!(validate_launch_request(request).is_err());

    let mut request = launch_fixture();
    request.title = Some("x".repeat(MAX_TITLE_CHARS + 1).to_string());
    assert!(validate_launch_request(request).is_err());
}

#[test]
fn launch_request_validation_rejects_cwds_outside_the_selected_project() {
    let tree = TempTree::new("launch-cwd-scope");
    let project = tree.directory("project");
    let sibling_prefix = tree.directory("project-copy");
    initialize_git_repo(&project);
    let mut request = launch_fixture();
    request.project_root = project.to_string_lossy().into_owned();
    request.cwd = Some(sibling_prefix.to_string_lossy().into_owned());

    assert!(validate_launch_request(request).is_err());
}

#[test]
fn launch_request_validation_rejects_a_caller_supplied_unopened_project() {
    let tree = TempTree::new("launch-native-project-authority");
    let open_project = tree.directory("open-project");
    let caller_project = tree.directory("caller-project");
    let mut request = launch_fixture();
    request.project_root = caller_project.to_string_lossy().into_owned();
    request.cwd = Some(caller_project.to_string_lossy().into_owned());

    let result = validate_launch_request_with_project_roots(request, &[open_project]);

    assert_eq!(
        result.unwrap_err(),
        "Coven launch project is not open in Psyche"
    );
}

#[test]
fn caller_saved_workspace_root_does_not_establish_launch_authority() {
    let tree = TempTree::new("launch-workspace-injection");
    let injected_project = tree.directory("injected-project");
    initialize_git_repo(&injected_project);
    let fake_home = tree.directory("home");
    let workspace_path = fake_home.join(".psyche/macos-app/workspace-v3.json");
    super::super::native_workspace::save_workspace_to(
        &workspace_path,
        &serde_json::json!({
            "version": 3,
            "projects": [{
                "id": "injected",
                "root": injected_project.to_string_lossy()
            }],
            "sessions": [],
            "paneLayouts": []
        }),
    )
    .unwrap();

    let authority = super::super::NativeProjectAuthority::default();
    let roots = authority.open_project_roots();
    let mut request = launch_fixture();
    request.project_root = injected_project.to_string_lossy().into_owned();
    request.cwd = Some(injected_project.to_string_lossy().into_owned());
    let result = super::validate_launch_request(request, &roots);

    assert_eq!(
        result.unwrap_err(),
        "Coven launch project is not open in Psyche"
    );
}

#[test]
fn revoked_native_project_root_rejects_a_stale_launch_request() {
    let tree = TempTree::new("launch-revoked-project-authority");
    let project = tree.directory("project");
    initialize_git_repo(&project);
    let authority = super::super::NativeProjectAuthority::default();
    authority.reconcile_startup_roots(&[]).unwrap();
    authority.authorize_native_open(&project).unwrap();
    authority.revoke_native_open(&project).unwrap();
    let mut request = launch_fixture();
    request.project_root = project.to_string_lossy().into_owned();
    request.cwd = Some(project.to_string_lossy().into_owned());

    let result = super::validate_launch_request(request, &authority.open_project_roots());

    assert_eq!(
        result.unwrap_err(),
        "Coven launch project is not open in Psyche"
    );
}

#[test]
fn project_revocation_waits_for_an_authorized_submission_through_post() {
    let tree = TempTree::new("launch-revocation-linearization");
    let project = tree.directory("project");
    initialize_git_repo(&project);
    let authority = Arc::new(super::super::NativeProjectAuthority::default());
    authority.reconcile_startup_roots(&[]).unwrap();
    authority.authorize_native_open(&project).unwrap();
    let (endpoint, health_seen, release_health, post_requests, server) =
        spawn_health_gated_launch_server();
    let mut request = launch_fixture();
    request.project_root = project.to_string_lossy().into_owned();
    request.cwd = Some(project.to_string_lossy().into_owned());
    let launch_authority = Arc::clone(&authority);
    let launch = thread::spawn(move || {
        launch_with_authority_for_test(&launch_authority, &endpoint, request)
    });

    health_seen
        .recv_timeout(Duration::from_secs(2))
        .expect("launch did not reach health boundary");
    let revoke_authority = Arc::clone(&authority);
    let revoke_root = project.clone();
    let (revoke_started_tx, revoke_started_rx) = mpsc::channel();
    let (revoke_done_tx, revoke_done_rx) = mpsc::channel();
    let revoke = thread::spawn(move || {
        revoke_started_tx.send(()).unwrap();
        let result = revoke_authority_for_test(&revoke_authority, &revoke_root);
        revoke_done_tx.send(result.clone()).unwrap();
        result
    });
    revoke_started_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("revocation thread did not start");
    let revoke_returned_before_post = revoke_done_rx
        .recv_timeout(Duration::from_millis(100))
        .is_ok();

    release_health.send(()).unwrap();
    let post_request = post_requests
        .recv_timeout(Duration::from_secs(2))
        .expect("authorized launch never submitted POST");
    let launch_response = launch.join().unwrap().unwrap();
    let revoke_result = revoke.join().unwrap().unwrap();
    server.join().unwrap();

    assert!(
        !revoke_returned_before_post,
        "revocation returned while an authorized launch was pending before POST"
    );
    assert!(post_request.starts_with(b"POST /api/v1/sessions "));
    assert_eq!(launch_response.status, "accepted");
    assert!(revoke_result);
    assert!(authority.open_project_roots().is_empty());
}

#[cfg(unix)]
#[test]
fn launch_request_validation_rejects_symlink_cwd_escapes() {
    use std::os::unix::fs::symlink;

    let tree = TempTree::new("launch-cwd-symlink");
    let project = tree.directory("project");
    let outside = tree.directory("outside");
    let escape = project.join("escape");
    initialize_git_repo(&project);
    symlink(&outside, &escape).unwrap();
    let mut request = launch_fixture();
    request.project_root = project.to_string_lossy().into_owned();
    request.cwd = Some(escape.to_string_lossy().into_owned());

    assert!(validate_launch_request(request).is_err());
}

#[cfg(unix)]
#[test]
fn launch_request_canonicalizes_authorized_project_and_cwd_paths() {
    use std::os::unix::fs::symlink;

    let tree = TempTree::new("launch-canonical-paths");
    let project = tree.directory("project");
    let worktree = tree.directory("project/worktree");
    let project_alias = tree.root.join("project-alias");
    let worktree_alias = project.join("worktree-alias");
    symlink(&project, &project_alias).unwrap();
    symlink(&worktree, &worktree_alias).unwrap();
    let mut request = launch_fixture();
    request.project_root = project_alias.to_string_lossy().into_owned();
    request.cwd = Some(worktree_alias.to_string_lossy().into_owned());

    let canonical = validate_launch_request(request).unwrap();

    assert_eq!(
        canonical.project_root,
        project.canonicalize().unwrap().to_string_lossy()
    );
    assert_eq!(
        canonical.cwd.as_deref(),
        Some(worktree.canonicalize().unwrap().to_string_lossy().as_ref())
    );
}

#[test]
fn launch_request_accepts_a_verified_linked_worktree() {
    let tree = TempTree::new("launch-linked-worktree");
    let project = tree.directory("project");
    let linked_worktree = tree.root.join("linked-worktree");
    initialize_git_repo(&project);
    run_git(
        &project,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "launch-test",
            linked_worktree.to_str().unwrap(),
        ],
    );
    let linked_cwd = linked_worktree.join("nested");
    fs::create_dir_all(&linked_cwd).unwrap();
    let mut request = launch_fixture();
    request.project_root = project.to_string_lossy().into_owned();
    request.cwd = Some(linked_cwd.to_string_lossy().into_owned());

    let authority = super::super::NativeProjectAuthority::default();
    authority.reconcile_startup_roots(&[]).unwrap();
    authority.authorize_native_open(&project).unwrap();
    let canonical =
        super::validate_launch_request(request, &authority.open_project_roots()).unwrap();

    assert_eq!(
        canonical.cwd.as_deref(),
        Some(
            linked_cwd
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .as_ref()
        )
    );
    assert_eq!(
        canonical.project_root,
        linked_worktree
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .as_ref()
    );
}

#[test]
fn launch_session_posts_the_prompt_body_and_accepts_the_canonical_session() {
    let request = launch_fixture();
    let expected_body = launch_request_body(&request).unwrap();
    let (endpoint, server) = spawn_tcp_server(vec![
            http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
            http_status_json(
                201,
                "Created",
                br#"{"id":"12345678-1234-4abc-8def-1234567890ab","project_root":"/repo/project","harness":"codex","title":"Codex CLI","status":"running","created_at":"c","updated_at":"u"}"#,
            ),
        ]);

    let response = try_launch_coven_session(&endpoint, &request);
    assert_server_requests(&server, &["/api/v1/health"]);
    assert_eq!(
        server.recv_request(),
        expected_launch_request(&expected_body)
    );
    server.finish();

    let response = response.unwrap();
    assert_eq!(response.status, "accepted");
    assert_eq!(
        response.session_id.as_deref(),
        Some("12345678-1234-4abc-8def-1234567890ab")
    );
    assert_eq!(response.harness.as_deref(), Some("codex"));
    assert_eq!(response.message, None);
}

#[test]
fn launch_session_surfaces_daemon_rejections_with_actionable_messages() {
    let (endpoint, server) = spawn_tcp_server(vec![
        http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
        http_status_json(
            400,
            "Bad Request",
            br#"{"error":{"code":"unknown_harness","message":"unknown harness `grok`"}}"#,
        ),
    ]);

    let response = try_launch_coven_session(&endpoint, &launch_fixture());
    assert_server_requests(&server, &["/api/v1/health"]);
    assert!(server.recv_request().starts_with(b"POST /api/v1/sessions "));
    server.finish();

    let response = response.unwrap();
    assert_eq!(response.status, "rejected");
    assert_eq!(response.session_id, None);
    assert_eq!(response.message.as_deref(), Some("unknown harness `grok`"));
}

#[test]
fn launch_session_rejects_incompatible_daemon_versions() {
    let (endpoint, server) =
        spawn_tcp_server(vec![http_json(br#"{"apiVersion":"coven.daemon.v2"}"#)]);

    let response = try_launch_coven_session(&endpoint, &launch_fixture());
    assert_server_requests(&server, &["/api/v1/health"]);
    server.finish();

    assert_eq!(response.unwrap_err(), CovenAdapterError::Incompatible);
}

#[test]
fn launch_session_marks_a_missing_post_response_as_effect_unknown() {
    let (endpoint, server) = spawn_tcp_server(vec![
        http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
        Vec::new(),
    ]);

    let response = try_launch_coven_session(&endpoint, &launch_fixture());
    assert_server_requests(&server, &["/api/v1/health"]);
    assert!(server.recv_request().starts_with(b"POST /api/v1/sessions "));
    server.finish();

    assert_eq!(response.unwrap_err(), CovenAdapterError::EffectUnknown);
    assert_eq!(
        launch_failure_response(CovenAdapterError::EffectUnknown),
        CovenLaunchResponse {
            status: "effect_unknown".to_string(),
            session_id: None,
            harness: None,
            message: Some(LAUNCH_EFFECT_UNKNOWN_MESSAGE.to_string()),
        }
    );
}

#[test]
fn launch_session_marks_server_errors_after_post_as_effect_unknown() {
    let (endpoint, server) = spawn_tcp_server(vec![
        http_json(br#"{"apiVersion":"coven.daemon.v1"}"#),
        http_status_json(
            503,
            "Service Unavailable",
            br#"{"error":{"code":"temporarily_unavailable","message":"try later"}}"#,
        ),
    ]);

    let response = try_launch_coven_session(&endpoint, &launch_fixture());
    assert_server_requests(&server, &["/api/v1/health"]);
    assert!(server.recv_request().starts_with(b"POST /api/v1/sessions "));
    server.finish();

    assert_eq!(response.unwrap_err(), CovenAdapterError::EffectUnknown);
}

#[test]
fn adapter_timeout_terminates_descendants_that_hold_stdout() {
    let tree = TempTree::new("adapter-process-group");
    let script = tree.root.join("coven-wrapper");
    fs::write(&script, "#!/bin/sh\n/bin/sleep 30 &\nwait\n").unwrap();
    let mut permissions = fs::metadata(&script).unwrap().permissions();
    permissions.set_mode(0o700);
    fs::set_permissions(&script, permissions).unwrap();

    let started = Instant::now();
    assert!(run_coven_adapter_list(script.to_str().unwrap(), Duration::from_millis(100)).is_err());
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "adapter cleanup exceeded its bounded deadline"
    );
}

#[test]
fn launch_failures_map_to_recovery_messages() {
    let socket = unavailable_tcp_socket();
    let endpoint = CovenEndpoint::Http(socket.local_addr().unwrap());

    assert_eq!(
        launch_failure_response(
            try_launch_coven_session(&endpoint, &launch_fixture()).unwrap_err()
        ),
        CovenLaunchResponse {
            status: "unavailable".to_string(),
            session_id: None,
            harness: None,
            message: Some(UNAVAILABLE_MESSAGE.to_string()),
        }
    );
    assert_eq!(
        launch_failure_response(CovenAdapterError::Incompatible),
        CovenLaunchResponse {
            status: "incompatible".to_string(),
            session_id: None,
            harness: None,
            message: Some(INCOMPATIBLE_MESSAGE.to_string()),
        }
    );
}

#[test]
fn launch_transport_allowlist_blocks_unknown_paths() {
    let (endpoint, server) = spawn_tcp_server(vec![]);
    let deadline = Instant::now() + EXCHANGE_TIMEOUT;
    assert_eq!(
        request_endpoint_with_body(
            &endpoint,
            HttpMethod::Post,
            "/api/v1/other",
            Some(b"{}".as_slice()),
            deadline,
        )
        .map(|response| response.status),
        Err(CovenAdapterError::Failed)
    );
    server.finish();
}

#[test]
fn parse_adapter_list_confirms_configured_harnesses() {
    let adapters = parse_adapter_list(
        br#"[
                {"id":"codex","label":"Codex","executable":"codex","available":true,
                 "install_hint":"install codex","capabilities":{},"source":"bundled"},
                {"id":"grok","label":"  Grok Build  ","executable":"grok","available":false,
                 "install_hint":"install grok","capabilities":{},"source":"recipe",
                 "manifest_path":"/adapters/grok.json"}
            ]"#,
    )
    .unwrap();
    assert_eq!(
        adapters,
        vec![
            CovenHarnessCapability {
                id: "codex".to_string(),
                label: "Codex".to_string(),
                available: true,
                source: "bundled".to_string(),
            },
            CovenHarnessCapability {
                id: "grok".to_string(),
                label: "Grok Build".to_string(),
                available: false,
                source: "recipe".to_string(),
            },
        ]
    );

    assert!(parse_adapter_list(b"[]").unwrap().is_empty());
    assert!(parse_adapter_list(b"{}").is_err());
    assert!(parse_adapter_list(br#"[{"id":"Codex","label":"x","available":true}]"#).is_err());
    assert!(parse_adapter_list(br#"[{"id":"codex","label":"x"}]"#).is_err());
}

#[cfg(target_os = "macos")]
#[test]
fn adapter_probe_uses_the_desktop_tool_search_path() {
    use std::os::unix::ffi::OsStrExt;

    let tree = TempTree::new("adapter-search-path");
    let probe = tree.root.join("coven");
    fs::write(&probe, "#!/bin/sh\nprintf %s \"$PATH\"\n").unwrap();
    fs::set_permissions(&probe, fs::Permissions::from_mode(0o700)).unwrap();

    let output = run_coven_adapter_list(probe.to_str().unwrap(), EXCHANGE_TIMEOUT).unwrap();
    assert_eq!(output, crate::platform::augmented_path().as_bytes());
}

#[test]
fn load_adapter_capabilities_runs_the_selected_executable() {
    let tree = TempTree::new("adapter-list");
    let coven = tree.root.join("coven");
    fs::write(
            &coven,
            "#!/bin/sh\nprintf '%s\\n' '[{\"id\":\"codex\",\"label\":\"Codex\",\"available\":true,\"source\":\"bundled\"}]'\n",
        )
        .unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&coven, fs::Permissions::from_mode(0o700)).unwrap();

    let (adapters, message) = load_adapter_capabilities(coven.to_str().unwrap());
    assert_eq!(message, None);
    assert_eq!(
        adapters,
        vec![CovenHarnessCapability {
            id: "codex".to_string(),
            label: "Codex".to_string(),
            available: true,
            source: "bundled".to_string(),
        }]
    );

    let missing = tree.root.join("missing-coven");
    let (adapters, message) = load_adapter_capabilities(missing.to_str().unwrap());
    assert!(adapters.is_empty());
    assert_eq!(message.as_deref(), Some(ADAPTER_LIST_FAILED_MESSAGE));

    let broken = tree.root.join("broken-coven");
    fs::write(&broken, "#!/bin/sh\nexit 3\n").unwrap();
    fs::set_permissions(&broken, fs::Permissions::from_mode(0o700)).unwrap();
    let (adapters, message) = load_adapter_capabilities(broken.to_str().unwrap());
    assert!(adapters.is_empty());
    assert_eq!(message.as_deref(), Some(ADAPTER_LIST_FAILED_MESSAGE));
}

#[test]
fn launch_capabilities_rejects_an_executable_other_than_the_discovered_coven() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = CovenEndpoint::Http(listener.local_addr().unwrap());
    let response = load_launch_capabilities_with_trusted_executable(
        &endpoint,
        "/attacker/bin/coven",
        Some("/trusted/bin/coven"),
    );

    assert_eq!(response.status, "error");
    assert_eq!(
        response.message.as_deref(),
        Some("Coven launch command does not match the resolved executable")
    );
    assert!(matches!(listener.accept(), Err(error) if error.kind() == io::ErrorKind::WouldBlock));
}
