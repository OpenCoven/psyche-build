//! Discover, launch and stop Coven sessions. Discovery runs blocking work on
//! a worker and returns an error response if it cannot obtain a usable result.
//! Keep that outcome distinct from a successful discovery with no sessions.
//! The Unix commands and their platform fallbacks share the renderer contract.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
#[cfg(unix)]
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
#[cfg(unix)]
use std::net::{Shutdown, TcpStream};
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::Url;

#[cfg(unix)]
const EXCHANGE_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(unix)]
const ADAPTER_LIST_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(unix)]
const MAX_REQUEST_BYTES: usize = 256 * 1024;
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
#[cfg(unix)]
const MAX_PROMPT_CHARS: usize = 8_192;
#[cfg(unix)]
const MAX_TITLE_CHARS: usize = 128;
#[cfg(unix)]
const MAX_LAUNCH_PATH_CHARS: usize = 4_096;
#[cfg(unix)]
const MAX_HARNESS_ID_CHARS: usize = 64;
#[cfg(unix)]
const MAX_ADAPTER_LIST_BYTES: usize = 256 * 1024;
#[cfg(unix)]
const MAX_DAEMON_ERROR_MESSAGE_CHARS: usize = 512;
const STABLE_API_VERSION: &str = "coven.daemon.v1";
const MAX_JAVASCRIPT_SAFE_INTEGER_U64: u64 = 9_007_199_254_740_991;
const UNAVAILABLE_MESSAGE: &str = "Coven daemon is not running; run `coven daemon start`";
const INCOMPATIBLE_MESSAGE: &str = "Coven daemon API update required";
const ERROR_MESSAGE: &str = "Coven sessions could not be loaded";
#[cfg(unix)]
const LAUNCH_REJECTED_MESSAGE: &str = "Coven rejected the launch request";
const LAUNCH_FAILED_MESSAGE: &str = "Coven launch could not be completed";
const LAUNCH_EFFECT_UNKNOWN_MESSAGE: &str =
    "Coven launch outcome is unknown; inspect Coven sessions before retrying";
#[cfg(unix)]
const ADAPTER_LIST_FAILED_MESSAGE: &str = "Coven adapters could not be listed";

#[derive(Debug, PartialEq, Eq)]
enum CovenEndpoint {
    Unix(PathBuf),
    Http(SocketAddr),
}

#[derive(Clone, Copy)]
enum HttpMethod {
    Get,
    Post,
}

impl HttpMethod {
    fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum HttpResponseError {
    Malformed,
    #[cfg_attr(not(all(test, unix)), allow(dead_code))]
    Status(u16),
    TooLarge,
}

#[derive(Debug, PartialEq, Eq)]
enum CovenAdapterError {
    Unavailable,
    Incompatible,
    Failed,
    EffectUnknown,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CovenHealthResponse {
    api_version: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CovenProjectScope {
    project_root: String,
    #[serde(default)]
    worktree_roots: Vec<String>,
}

#[derive(Clone, Debug)]
struct CanonicalProjectScope {
    project_root: String,
    owned_roots: HashSet<PathBuf>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CovenSessionSummary {
    id: String,
    project_root: String,
    cwd: Option<String>,
    labels: Vec<String>,
    harness: Option<String>,
    model: Option<String>,
    current_task: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    title: Option<String>,
    status: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
    archived_at: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CovenSessionsResponse {
    status: String,
    sessions: Vec<CovenSessionSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
#[derive(Debug, Serialize, PartialEq, Eq)]
pub(crate) struct CovenSessionsUnavailableResponse {
    status: &'static str,
    reason: &'static str,
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
fn windows_transport_unavailable_response() -> CovenSessionsUnavailableResponse {
    CovenSessionsUnavailableResponse {
        status: "unavailable",
        reason: "local Coven Unix socket transport is unsupported on Windows",
    }
}

fn error_response() -> CovenSessionsResponse {
    CovenSessionsResponse {
        status: "error".to_string(),
        sessions: Vec::new(),
        message: Some(ERROR_MESSAGE.to_string()),
    }
}

fn coven_environment<I>(values: I) -> Result<HashMap<String, String>, ()>
where
    I: IntoIterator<Item = (&'static str, Option<OsString>)>,
{
    let mut env = HashMap::new();
    for (key, value) in values {
        if let Some(value) = value {
            env.insert(key.to_string(), value.into_string().map_err(|_| ())?);
        }
    }
    Ok(env)
}

fn home_path(value: Option<OsString>) -> PathBuf {
    value
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

fn resolve_endpoint(env: &HashMap<String, String>, home: &Path) -> Result<CovenEndpoint, String> {
    if let Some(socket) = env.get("COVEN_SOCKET").filter(|value| !value.is_empty()) {
        return Ok(CovenEndpoint::Unix(PathBuf::from(socket)));
    }

    let has_url = env.contains_key("COVEN_URL");
    let has_port = env.contains_key("COVEN_PORT");

    if !has_url && !has_port {
        if let Some(coven_home) = env.get("COVEN_HOME").filter(|value| !value.is_empty()) {
            return Ok(CovenEndpoint::Unix(
                Path::new(coven_home).join("coven.sock"),
            ));
        }
    }

    if has_url {
        return parse_coven_url(env.get("COVEN_URL").expect("checked above"));
    }

    if has_port {
        let port = env
            .get("COVEN_PORT")
            .expect("checked above")
            .parse::<u16>()
            .map_err(|_| "COVEN_PORT must be a nonzero u16".to_string())?;
        if port == 0 {
            return Err("COVEN_PORT must be a nonzero u16".to_string());
        }
        return Ok(CovenEndpoint::Http(SocketAddr::from((
            [127, 0, 0, 1],
            port,
        ))));
    }

    Ok(CovenEndpoint::Unix(home.join(".coven").join("coven.sock")))
}

fn parse_coven_url(value: &str) -> Result<CovenEndpoint, String> {
    let endpoint = parse_raw_coven_authority(value)?;
    let url = Url::parse(value).map_err(|error| format!("invalid COVEN_URL: {error}"))?;
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err("COVEN_URL must not include a query, fragment, or non-root path".to_string());
    }

    Ok(CovenEndpoint::Http(endpoint))
}

fn parse_raw_coven_authority(value: &str) -> Result<SocketAddr, String> {
    let remainder = value
        .strip_prefix("http://")
        .ok_or_else(|| "COVEN_URL must use the literal http:// scheme".to_string())?;
    let authority_end = remainder
        .find(|character| matches!(character, '/' | '?' | '#'))
        .unwrap_or(remainder.len());
    let authority = &remainder[..authority_end];
    if authority.contains('@') {
        return Err("COVEN_URL must not include user info".to_string());
    }

    let (host, port) = if let Some(port) = authority.strip_prefix("[::1]:") {
        ("[::1]", port)
    } else {
        authority
            .split_once(':')
            .ok_or_else(|| "COVEN_URL must include an explicit port".to_string())?
    };
    let port = parse_explicit_port(port)?;
    let address = match host {
        "127.0.0.1" => IpAddr::from([127, 0, 0, 1]),
        "localhost" => IpAddr::from([127, 0, 0, 1]),
        "[::1]" => IpAddr::V6(Ipv6Addr::LOCALHOST),
        _ => return Err("COVEN_URL host must be 127.0.0.1, localhost, or [::1]".to_string()),
    };

    Ok(SocketAddr::new(address, port))
}

fn parse_explicit_port(value: &str) -> Result<u16, String> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("COVEN_URL must include a nonzero decimal u16 port".to_string());
    }
    let port = value
        .parse::<u16>()
        .map_err(|_| "COVEN_URL must include a nonzero decimal u16 port".to_string())?;
    if port == 0 {
        return Err("COVEN_URL must include a nonzero decimal u16 port".to_string());
    }
    Ok(port)
}

pub(crate) fn is_safe_session_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

#[cfg(all(test, unix))]
fn load_coven_sessions(
    endpoint: &CovenEndpoint,
    project_roots: &[PathBuf],
) -> CovenSessionsResponse {
    let project_scopes = default_project_scopes(project_roots);
    load_coven_sessions_with_scopes(endpoint, project_roots, &project_scopes)
}

#[cfg(unix)]
fn load_coven_sessions_with_scopes(
    endpoint: &CovenEndpoint,
    project_roots: &[PathBuf],
    project_scopes: &[CovenProjectScope],
) -> CovenSessionsResponse {
    match try_load_coven_sessions(endpoint, project_roots, project_scopes) {
        Ok(sessions) => CovenSessionsResponse {
            status: "ready".to_string(),
            sessions,
            message: None,
        },
        Err(CovenAdapterError::Unavailable) => CovenSessionsResponse {
            status: "unavailable".to_string(),
            sessions: Vec::new(),
            message: Some(UNAVAILABLE_MESSAGE.to_string()),
        },
        Err(CovenAdapterError::Incompatible) => CovenSessionsResponse {
            status: "incompatible".to_string(),
            sessions: Vec::new(),
            message: Some(INCOMPATIBLE_MESSAGE.to_string()),
        },
        Err(CovenAdapterError::Failed | CovenAdapterError::EffectUnknown) => error_response(),
    }
}

#[cfg(unix)]
fn discover(
    env: &HashMap<String, String>,
    home: &Path,
    project_roots: Vec<String>,
    project_scopes: Option<Vec<CovenProjectScope>>,
) -> CovenSessionsResponse {
    let endpoint = match resolve_endpoint(env, home) {
        Ok(endpoint) => endpoint,
        Err(_) => return error_response(),
    };
    let project_roots = project_roots
        .into_iter()
        .map(PathBuf::from)
        .collect::<Vec<_>>();
    let project_scopes = project_scopes.unwrap_or_else(|| default_project_scopes(&project_roots));

    load_coven_sessions_with_scopes(&endpoint, &project_roots, &project_scopes)
}

#[cfg(unix)]
#[tauri::command]
pub(crate) async fn coven_sessions(
    project_roots: Vec<String>,
    project_scopes: Option<Vec<CovenProjectScope>>,
) -> CovenSessionsResponse {
    match tauri::async_runtime::spawn_blocking(move || {
        let env = match coven_environment([
            ("COVEN_SOCKET", std::env::var_os("COVEN_SOCKET")),
            ("COVEN_HOME", std::env::var_os("COVEN_HOME")),
            ("COVEN_URL", std::env::var_os("COVEN_URL")),
            ("COVEN_PORT", std::env::var_os("COVEN_PORT")),
        ]) {
            Ok(env) => env,
            Err(()) => return error_response(),
        };
        let home = home_path(std::env::var_os("HOME"));

        discover(&env, &home, project_roots, project_scopes)
    })
    .await
    {
        Ok(response) => response,
        Err(_) => error_response(),
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn coven_sessions(
    _project_roots: Vec<String>,
    _project_scopes: Option<Vec<CovenProjectScope>>,
) -> CovenSessionsUnavailableResponse {
    windows_transport_unavailable_response()
}

#[cfg(unix)]
#[tauri::command]
pub(crate) async fn coven_session_kill(session_id: String) -> Result<(), String> {
    match tauri::async_runtime::spawn_blocking(move || {
        if !is_safe_session_id(&session_id) {
            return Err("Invalid Coven session".to_string());
        }
        let env = coven_environment([
            ("COVEN_SOCKET", std::env::var_os("COVEN_SOCKET")),
            ("COVEN_HOME", std::env::var_os("COVEN_HOME")),
            ("COVEN_URL", std::env::var_os("COVEN_URL")),
            ("COVEN_PORT", std::env::var_os("COVEN_PORT")),
        ])
        .map_err(|()| adapter_error_message(CovenAdapterError::Failed).to_string())?;
        let home = home_path(std::env::var_os("HOME"));
        let endpoint = resolve_endpoint(&env, &home)
            .map_err(|_| adapter_error_message(CovenAdapterError::Failed).to_string())?;

        try_kill_coven_session(&endpoint, &session_id)
            .map_err(|error| adapter_error_message(error).to_string())
    })
    .await
    {
        Ok(result) => result,
        Err(_) => Err(adapter_error_message(CovenAdapterError::Failed).to_string()),
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn coven_session_kill(_session_id: String) -> Result<(), String> {
    Err("Local Coven session control is unsupported on Windows".to_string())
}

/// A prompt-backed launch request routed through the Coven daemon. The raw
/// prompt travels only inside this request body over the local daemon
/// transport — never as process argv and never into the persisted launch
/// model.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CovenLaunchRequest {
    project_root: String,
    #[serde(default)]
    cwd: Option<String>,
    harness: String,
    prompt: String,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CovenLaunchResponse {
    /// `accepted` (daemon created the canonical session), `rejected` (the
    /// daemon refused the launch with an actionable message),
    /// `unavailable`/`incompatible` (recovery required at the runtime
    /// authority), or `error`.
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    harness: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CovenHarnessCapability {
    id: String,
    label: String,
    available: bool,
    source: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CovenLaunchCapabilities {
    /// `ready` (daemon health confirmed at the pinned API version),
    /// `unavailable`/`incompatible` (recovery required), or `error`.
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_version: Option<String>,
    adapters: Vec<CovenHarnessCapability>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[cfg(unix)]
fn is_safe_harness_id(id: &str) -> bool {
    (1..=MAX_HARNESS_ID_CHARS).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

#[cfg(unix)]
fn is_bounded_launch_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= MAX_LAUNCH_PATH_CHARS
        && path
            .bytes()
            .all(|byte| byte != 0 && !byte.is_ascii_control())
}

#[cfg(unix)]
fn validate_launch_request(
    mut request: CovenLaunchRequest,
    open_project_roots: &[PathBuf],
) -> Result<CovenLaunchRequest, String> {
    if !is_bounded_launch_path(&request.project_root) {
        return Err("Coven launch requires a bounded project root".to_string());
    }
    if let Some(cwd) = request.cwd.as_deref() {
        if !is_bounded_launch_path(cwd) {
            return Err("Coven launch requires a bounded working directory".to_string());
        }
    }
    if !is_safe_harness_id(&request.harness) {
        return Err("Coven launch requires a safe harness id".to_string());
    }
    let prompt = request.prompt.trim();
    if prompt.is_empty() {
        return Err("Coven launch requires a non-empty prompt".to_string());
    }
    if prompt.chars().count() > MAX_PROMPT_CHARS {
        return Err(format!(
            "Coven launch prompt exceeds the {MAX_PROMPT_CHARS}-character limit"
        ));
    }
    if prompt.contains('\0') {
        return Err("Coven launch prompt must not contain NUL".to_string());
    }
    if let Some(title) = request.title.as_deref() {
        if title.chars().count() > MAX_TITLE_CHARS || title.contains('\0') {
            return Err("Coven launch title must be bounded and NUL-free".to_string());
        }
    }

    let requested_project_root = super::canonical_project_root(&request.project_root)
        .map_err(|_| "Coven launch project root is unavailable".to_string())?;
    let open_project_root = open_project_roots
        .iter()
        .find(|root| **root == requested_project_root)
        .ok_or_else(|| "Coven launch project is not open in Psyche".to_string())?;
    let open_project_root = open_project_root.to_string_lossy();
    let requested_cwd = request.cwd.as_deref().unwrap_or(open_project_root.as_ref());
    let opened_cwd =
        super::open_pty_cwd(open_project_root.as_ref(), requested_cwd).map_err(|_| {
            "Coven launch working directory is outside the project or its linked worktrees"
                .to_string()
        })?;

    let canonical_cwd = opened_cwd.canonical_path.clone();
    let daemon_project_root = super::verified_worktree_root(
        open_project_root.as_ref(),
        &canonical_cwd,
    )
    .map_err(|_| {
        "Coven launch working directory is outside the project or its linked worktrees".to_string()
    })?;

    request.project_root = daemon_project_root.to_string_lossy().into_owned();
    if request.cwd.is_some() {
        request.cwd = Some(canonical_cwd.to_string_lossy().into_owned());
    }
    request.prompt = prompt.to_string();
    Ok(request)
}

/// Build the daemon launch body. The title deliberately never defaults to the
/// prompt: the daemon would otherwise echo the raw prompt into `coven
/// sessions` titles, which Psyche Build surfaces in its session rail.
#[cfg(unix)]
fn launch_request_body(request: &CovenLaunchRequest) -> Result<Vec<u8>, String> {
    let title = match request.title.as_deref().map(str::trim) {
        Some(title) if !title.is_empty() => title.to_string(),
        _ => format!("Coven {}", request.harness),
    };
    let mut body = serde_json::Map::new();
    body.insert(
        "projectRoot".to_string(),
        Value::String(request.project_root.clone()),
    );
    if let Some(cwd) = request.cwd.as_deref() {
        body.insert("cwd".to_string(), Value::String(cwd.to_string()));
    }
    body.insert(
        "harness".to_string(),
        Value::String(request.harness.clone()),
    );
    body.insert("prompt".to_string(), Value::String(request.prompt.clone()));
    body.insert("title".to_string(), Value::String(title));
    serde_json::to_vec(&Value::Object(body)).map_err(|error| error.to_string())
}

#[cfg(unix)]
fn bounded_daemon_error_message(body: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let message = value
        .get("error")?
        .get("message")?
        .as_str()?
        .trim()
        .chars()
        .take(MAX_DAEMON_ERROR_MESSAGE_CHARS)
        .collect::<String>();
    (!message.is_empty()).then_some(message)
}

#[cfg(unix)]
fn rejected_launch_response(body: &[u8]) -> CovenLaunchResponse {
    CovenLaunchResponse {
        status: "rejected".to_string(),
        session_id: None,
        harness: None,
        message: Some(
            bounded_daemon_error_message(body)
                .unwrap_or_else(|| LAUNCH_REJECTED_MESSAGE.to_string()),
        ),
    }
}

#[cfg(unix)]
fn parse_launch_record(body: &[u8]) -> Result<(String, Option<String>), CovenAdapterError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| CovenAdapterError::Failed)?;
    let session_id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| is_safe_session_id(id))
        .ok_or(CovenAdapterError::Failed)?
        .to_string();
    let harness = value
        .get("harness")
        .and_then(Value::as_str)
        .filter(|harness| is_safe_harness_id(harness))
        .map(str::to_string);
    Ok((session_id, harness))
}

#[cfg(unix)]
fn try_launch_coven_session(
    endpoint: &CovenEndpoint,
    request: &CovenLaunchRequest,
) -> Result<CovenLaunchResponse, CovenAdapterError> {
    let deadline = Instant::now() + EXCHANGE_TIMEOUT;
    let health_body = request_endpoint(endpoint, HttpMethod::Get, "/api/v1/health", deadline)?;
    let health: CovenHealthResponse =
        serde_json::from_slice(&health_body).map_err(|_| CovenAdapterError::Failed)?;
    if health.api_version != STABLE_API_VERSION {
        return Err(CovenAdapterError::Incompatible);
    }

    let body = launch_request_body(request).map_err(|_| CovenAdapterError::Failed)?;
    let response = request_endpoint_with_body(
        endpoint,
        HttpMethod::Post,
        "/api/v1/sessions",
        Some(&body),
        deadline,
    )
    .map_err(|_| CovenAdapterError::EffectUnknown)?;
    if response.status == 400 || response.status == 403 || response.status == 404 {
        return Ok(rejected_launch_response(&response.body));
    }
    if response.status >= 500 {
        return Err(CovenAdapterError::EffectUnknown);
    }
    if !(200..=299).contains(&response.status) {
        return Err(CovenAdapterError::Failed);
    }
    let (session_id, harness) =
        parse_launch_record(&response.body).map_err(|_| CovenAdapterError::EffectUnknown)?;
    Ok(CovenLaunchResponse {
        status: "accepted".to_string(),
        session_id: Some(session_id),
        harness,
        message: None,
    })
}

#[cfg(unix)]
fn try_load_launch_capabilities(
    endpoint: &CovenEndpoint,
    coven_binary: &str,
) -> CovenLaunchCapabilities {
    let deadline = Instant::now() + EXCHANGE_TIMEOUT;
    let failure = |error: CovenAdapterError| CovenLaunchCapabilities {
        status: match error {
            CovenAdapterError::Unavailable => "unavailable",
            CovenAdapterError::Incompatible => "incompatible",
            CovenAdapterError::Failed | CovenAdapterError::EffectUnknown => "error",
        }
        .to_string(),
        api_version: None,
        adapters: Vec::new(),
        message: Some(adapter_launch_message(error).to_string()),
    };
    let health_body = match request_endpoint(endpoint, HttpMethod::Get, "/api/v1/health", deadline)
    {
        Ok(body) => body,
        Err(error) => return failure(error),
    };
    let health: CovenHealthResponse = match serde_json::from_slice(&health_body) {
        Ok(health) => health,
        Err(_) => return failure(CovenAdapterError::Failed),
    };
    if health.api_version != STABLE_API_VERSION {
        return failure(CovenAdapterError::Incompatible);
    }
    let adapters = load_adapter_capabilities(coven_binary);
    CovenLaunchCapabilities {
        status: "ready".to_string(),
        api_version: Some(health.api_version),
        adapters: adapters.0,
        message: adapters.1,
    }
}

/// Query the selected Coven executable for its configured harness adapters.
/// The daemon owns launch acceptance; the executable owns the adapter
/// registry, so capability confirmation must come from `coven adapter list`.
#[cfg(unix)]
fn load_adapter_capabilities(coven_binary: &str) -> (Vec<CovenHarnessCapability>, Option<String>) {
    match run_coven_adapter_list(coven_binary, ADAPTER_LIST_TIMEOUT) {
        Ok(stdout) => match parse_adapter_list(&stdout) {
            Ok(adapters) => (adapters, None),
            Err(_) => (Vec::new(), Some(ADAPTER_LIST_FAILED_MESSAGE.to_string())),
        },
        Err(_) => (Vec::new(), Some(ADAPTER_LIST_FAILED_MESSAGE.to_string())),
    }
}

/// Parse `coven adapter list --json`: an array of harness summaries with at
/// least `id`, `label`, `available`, and `source`. Unknown fields are
/// ignored so additive CLI changes stay compatible.
#[cfg(unix)]
fn parse_adapter_list(stdout: &[u8]) -> Result<Vec<CovenHarnessCapability>, ()> {
    let value: Value = serde_json::from_slice(stdout).map_err(|_| ())?;
    let entries = value.as_array().ok_or(())?;
    let mut adapters = Vec::new();
    for entry in entries {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| is_safe_harness_id(id))
            .ok_or(())?;
        let label = entry
            .get("label")
            .and_then(Value::as_str)
            .map(|label| {
                label
                    .trim()
                    .chars()
                    .take(MAX_TITLE_CHARS)
                    .collect::<String>()
            })
            .filter(|label| !label.is_empty())
            .ok_or(())?;
        let available = entry.get("available").and_then(Value::as_bool).ok_or(())?;
        let source = entry
            .get("source")
            .and_then(Value::as_str)
            .map(|source| source.trim().chars().take(64).collect::<String>())
            .unwrap_or_else(|| "unknown".to_string());
        adapters.push(CovenHarnessCapability {
            id: id.to_string(),
            label,
            available,
            source,
        });
    }
    Ok(adapters)
}

#[cfg(unix)]
fn run_coven_adapter_list(coven_binary: &str, timeout: Duration) -> Result<Vec<u8>, ()> {
    use std::process::Stdio;

    let mut command = std::process::Command::new(coven_binary);
    #[cfg(target_os = "macos")]
    command.env("PATH", crate::platform::augmented_path());
    command
        .args(["adapter", "list", "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|_| ())?;
    let Some(stdout) = child.stdout.take() else {
        terminate_process_group(child.id());
        let _ = child.kill();
        let _ = child.wait();
        return Err(());
    };
    let reader = std::thread::spawn(move || {
        let mut bounded = stdout.take((MAX_ADAPTER_LIST_BYTES + 1) as u64);
        let mut buffer = Vec::new();
        io::Read::read_to_end(&mut bounded, &mut buffer)
            .map(|_| buffer)
            .map_err(|_| ())
    });
    let deadline = Instant::now() + timeout;
    let mut status = None;
    while status.is_none() {
        if Instant::now() >= deadline {
            break;
        }
        match child.try_wait() {
            Ok(Some(exit)) => status = Some(exit),
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(_) => break,
        }
    }
    terminate_process_group(child.id());
    let _ = child.kill();
    let _ = child.wait();
    let buffer = reader.join().map_err(|_| ())??;
    if buffer.len() > MAX_ADAPTER_LIST_BYTES || !status.is_some_and(|exit| exit.success()) {
        return Err(());
    }
    Ok(buffer)
}

#[cfg(unix)]
fn terminate_process_group(child_id: u32) {
    let process_group = -(child_id as i32);
    unsafe {
        libc::kill(process_group, libc::SIGKILL);
    }
}

fn adapter_launch_message(error: CovenAdapterError) -> &'static str {
    match error {
        CovenAdapterError::Unavailable => UNAVAILABLE_MESSAGE,
        CovenAdapterError::Incompatible => INCOMPATIBLE_MESSAGE,
        CovenAdapterError::Failed => LAUNCH_FAILED_MESSAGE,
        CovenAdapterError::EffectUnknown => LAUNCH_EFFECT_UNKNOWN_MESSAGE,
    }
}

fn launch_failure_response(error: CovenAdapterError) -> CovenLaunchResponse {
    CovenLaunchResponse {
        status: match error {
            CovenAdapterError::Unavailable => "unavailable".to_string(),
            CovenAdapterError::Incompatible => "incompatible".to_string(),
            CovenAdapterError::Failed => "error".to_string(),
            CovenAdapterError::EffectUnknown => "effect_unknown".to_string(),
        },
        session_id: None,
        harness: None,
        message: Some(adapter_launch_message(error).to_string()),
    }
}

#[cfg(unix)]
fn coven_launch_environment() -> Result<CovenEndpoint, String> {
    let env = coven_environment([
        ("COVEN_SOCKET", std::env::var_os("COVEN_SOCKET")),
        ("COVEN_HOME", std::env::var_os("COVEN_HOME")),
        ("COVEN_URL", std::env::var_os("COVEN_URL")),
        ("COVEN_PORT", std::env::var_os("COVEN_PORT")),
    ])
    .map_err(|()| LAUNCH_FAILED_MESSAGE.to_string())?;
    let home = home_path(std::env::var_os("HOME"));
    resolve_endpoint(&env, &home).map_err(|_| LAUNCH_FAILED_MESSAGE.to_string())
}

#[cfg(unix)]
fn launch_validation_rejection(message: String) -> CovenLaunchResponse {
    CovenLaunchResponse {
        status: "rejected".to_string(),
        session_id: None,
        harness: None,
        message: Some(message),
    }
}

#[cfg(unix)]
#[tauri::command]
pub(crate) async fn coven_launch_session(
    webview: tauri::Webview,
    authority: tauri::State<'_, super::NativeProjectAuthority>,
    request: CovenLaunchRequest,
) -> Result<CovenLaunchResponse, String> {
    super::ensure_trusted_project_caller(webview.label())?;
    let authority = authority.inner().clone();
    Ok(
        match tauri::async_runtime::spawn_blocking(
            move || -> Result<CovenLaunchResponse, CovenAdapterError> {
                let requested_project_root = PathBuf::from(&request.project_root);
                let open_project_roots = authority.open_project_roots();
                let request = match validate_launch_request(request, &open_project_roots) {
                    Ok(request) => request,
                    Err(message) => return Ok(launch_validation_rejection(message)),
                };
                let _submission_lease = match authority.claim_submission(&requested_project_root) {
                    Ok(lease) => lease,
                    Err(message) => return Ok(launch_validation_rejection(message)),
                };
                let endpoint = coven_launch_environment().map_err(|_| CovenAdapterError::Failed)?;
                try_launch_coven_session(&endpoint, &request)
            },
        )
        .await
        {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => launch_failure_response(error),
            Err(_) => launch_failure_response(CovenAdapterError::Failed),
        },
    )
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn coven_launch_session(
    webview: tauri::Webview,
    _authority: tauri::State<'_, super::NativeProjectAuthority>,
    _request: CovenLaunchRequest,
) -> Result<CovenLaunchResponse, String> {
    super::ensure_trusted_project_caller(webview.label())?;
    Ok(launch_failure_response(CovenAdapterError::Unavailable))
}

#[cfg(unix)]
fn load_launch_capabilities_with_trusted_executable(
    endpoint: &CovenEndpoint,
    coven_path: &str,
    resolved_coven: Option<&str>,
) -> CovenLaunchCapabilities {
    let coven_path = match super::trusted_coven_executable_with(Some(coven_path), resolved_coven) {
        Ok(coven_path) => coven_path,
        Err(message) => {
            return CovenLaunchCapabilities {
                status: "error".to_string(),
                api_version: None,
                adapters: Vec::new(),
                message: Some(message),
            }
        }
    };
    try_load_launch_capabilities(endpoint, &coven_path)
}

#[cfg(unix)]
#[tauri::command]
pub(crate) async fn coven_launch_capabilities(coven_path: String) -> CovenLaunchCapabilities {
    match tauri::async_runtime::spawn_blocking(
        move || -> Result<CovenLaunchCapabilities, CovenAdapterError> {
            let endpoint = coven_launch_environment().map_err(|_| CovenAdapterError::Failed)?;
            let resolved_coven = super::which_on_path("coven");
            Ok(load_launch_capabilities_with_trusted_executable(
                &endpoint,
                &coven_path,
                resolved_coven.as_deref(),
            ))
        },
    )
    .await
    {
        Ok(Ok(capabilities)) => capabilities,
        Ok(Err(_)) | Err(_) => CovenLaunchCapabilities {
            status: "error".to_string(),
            api_version: None,
            adapters: Vec::new(),
            message: Some(LAUNCH_FAILED_MESSAGE.to_string()),
        },
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub(crate) async fn coven_launch_capabilities(coven_path: String) -> CovenLaunchCapabilities {
    if let Err(message) = super::trusted_coven_executable(&coven_path) {
        return CovenLaunchCapabilities {
            status: "error".to_string(),
            api_version: None,
            adapters: Vec::new(),
            message: Some(message),
        };
    }
    CovenLaunchCapabilities {
        status: "unavailable".to_string(),
        api_version: None,
        adapters: Vec::new(),
        message: Some("local Coven Unix socket transport is unsupported on Windows".to_string()),
    }
}

#[cfg(unix)]
fn try_load_coven_sessions(
    endpoint: &CovenEndpoint,
    project_roots: &[PathBuf],
    project_scopes: &[CovenProjectScope],
) -> Result<Vec<CovenSessionSummary>, CovenAdapterError> {
    let deadline = Instant::now() + EXCHANGE_TIMEOUT;
    let health_body = request_endpoint(endpoint, HttpMethod::Get, "/api/v1/health", deadline)?;
    let health: CovenHealthResponse =
        serde_json::from_slice(&health_body).map_err(|_| CovenAdapterError::Failed)?;
    if health.api_version != STABLE_API_VERSION {
        return Err(CovenAdapterError::Incompatible);
    }

    let sessions_body = request_endpoint(endpoint, HttpMethod::Get, "/api/v1/sessions", deadline)?;
    let sessions_value =
        serde_json::from_slice(&sessions_body).map_err(|_| CovenAdapterError::Failed)?;
    normalize_sessions_with_scopes(sessions_value, project_roots, project_scopes)
        .map_err(|_| CovenAdapterError::Failed)
}

#[cfg(unix)]
fn try_kill_coven_session(
    endpoint: &CovenEndpoint,
    session_id: &str,
) -> Result<(), CovenAdapterError> {
    if !is_safe_session_id(session_id) {
        return Err(CovenAdapterError::Failed);
    }

    let deadline = Instant::now() + EXCHANGE_TIMEOUT;
    let health_body = request_endpoint(endpoint, HttpMethod::Get, "/api/v1/health", deadline)?;
    let health: CovenHealthResponse =
        serde_json::from_slice(&health_body).map_err(|_| CovenAdapterError::Failed)?;
    if health.api_version != STABLE_API_VERSION {
        return Err(CovenAdapterError::Incompatible);
    }

    let kill_path = format!("/api/v1/sessions/{session_id}/kill");
    request_endpoint(endpoint, HttpMethod::Post, &kill_path, deadline)?;
    Ok(())
}

#[cfg(unix)]
fn adapter_error_message(error: CovenAdapterError) -> &'static str {
    match error {
        CovenAdapterError::Unavailable => UNAVAILABLE_MESSAGE,
        CovenAdapterError::Incompatible => INCOMPATIBLE_MESSAGE,
        CovenAdapterError::Failed => "Coven session could not be stopped",
        CovenAdapterError::EffectUnknown => "Coven session stop outcome is unknown",
    }
}

struct CovenApiResponse {
    status: u16,
    body: Vec<u8>,
}

#[cfg(unix)]
fn request_endpoint(
    endpoint: &CovenEndpoint,
    method: HttpMethod,
    path: &str,
    deadline: Instant,
) -> Result<Vec<u8>, CovenAdapterError> {
    let response = request_endpoint_with_body(endpoint, method, path, None, deadline)?;
    if !(200..=299).contains(&response.status) {
        return Err(CovenAdapterError::Failed);
    }
    Ok(response.body)
}

#[cfg(unix)]
fn request_endpoint_with_body(
    endpoint: &CovenEndpoint,
    method: HttpMethod,
    path: &str,
    body: Option<&[u8]>,
    deadline: Instant,
) -> Result<CovenApiResponse, CovenAdapterError> {
    let allowed = match method {
        HttpMethod::Get => matches!(path, "/api/v1/health" | "/api/v1/sessions"),
        HttpMethod::Post => {
            path == "/api/v1/sessions"
                || path
                    .strip_prefix("/api/v1/sessions/")
                    .and_then(|value| value.strip_suffix("/kill"))
                    .is_some_and(is_safe_session_id)
        }
    };
    if !allowed {
        return Err(CovenAdapterError::Failed);
    }
    if body.is_some_and(|bytes| bytes.len() > MAX_REQUEST_BYTES) {
        return Err(CovenAdapterError::Failed);
    }

    match endpoint {
        #[cfg(unix)]
        CovenEndpoint::Unix(socket) => {
            let mut stream = connect_unix_before(socket, deadline)
                .map_err(|error| categorize_io_error(&error, true))?;
            exchange_http(&mut stream, method, path, body, deadline)
        }
        CovenEndpoint::Http(address) => {
            if !address.ip().is_loopback() {
                return Err(CovenAdapterError::Failed);
            }
            let connect_timeout =
                remaining_before(deadline).map_err(|error| categorize_io_error(&error, false))?;
            let mut stream = TcpStream::connect_timeout(address, connect_timeout)
                .map_err(|error| categorize_io_error(&error, false))?;
            stream
                .set_nonblocking(true)
                .map_err(|error| categorize_io_error(&error, false))?;
            exchange_http(&mut stream, method, path, body, deadline)
        }
    }
}

#[cfg(unix)]
trait LocalHttpStream: Read + Write + AsRawFd {
    fn shutdown_write(&self) -> io::Result<()>;
}

#[cfg(unix)]
impl LocalHttpStream for TcpStream {
    fn shutdown_write(&self) -> io::Result<()> {
        self.shutdown(Shutdown::Write)
    }
}

#[cfg(unix)]
impl LocalHttpStream for UnixStream {
    fn shutdown_write(&self) -> io::Result<()> {
        self.shutdown(Shutdown::Write)
    }
}

#[cfg(unix)]
fn exchange_http<S: LocalHttpStream>(
    stream: &mut S,
    method: HttpMethod,
    path: &str,
    body: Option<&[u8]>,
    deadline: Instant,
) -> Result<CovenApiResponse, CovenAdapterError> {
    let mut request = format!(
        "{} {path} HTTP/1.1\r\nHost: coven\r\nAccept: application/json\r\n",
        method.as_str()
    );
    if let Some(bytes) = body {
        request.push_str("Content-Type: application/json\r\n");
        request.push_str(&format!("Content-Length: {}\r\n", bytes.len()));
    }
    request.push_str("Connection: close\r\n\r\n");
    write_all_before(stream, request.as_bytes(), deadline)
        .map_err(|error| categorize_io_error(&error, false))?;
    if let Some(bytes) = body {
        write_all_before(stream, bytes, deadline)
            .map_err(|error| categorize_io_error(&error, false))?;
    }
    flush_before(stream, deadline).map_err(|error| categorize_io_error(&error, false))?;
    remaining_before(deadline).map_err(|error| categorize_io_error(&error, false))?;
    stream
        .shutdown_write()
        .map_err(|error| categorize_io_error(&error, false))?;

    let response =
        read_to_end_before(stream, deadline).map_err(|error| categorize_io_error(&error, false))?;
    parse_http_response_with_status(&response).map_err(|_| CovenAdapterError::Failed)
}

#[cfg(unix)]
fn remaining_before(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|remaining| !remaining.is_zero())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "Coven exchange deadline elapsed"))
}

#[cfg(unix)]
fn write_all_before<S: LocalHttpStream>(
    stream: &mut S,
    mut bytes: &[u8],
    deadline: Instant,
) -> io::Result<()> {
    while !bytes.is_empty() {
        remaining_before(deadline)?;
        match stream.write(bytes) {
            Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero)),
            Ok(written) => bytes = &bytes[written..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                wait_for_io(stream.as_raw_fd(), libc::POLLOUT, deadline)?;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn flush_before<S: LocalHttpStream>(stream: &mut S, deadline: Instant) -> io::Result<()> {
    loop {
        remaining_before(deadline)?;
        match stream.flush() {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                wait_for_io(stream.as_raw_fd(), libc::POLLOUT, deadline)?;
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(unix)]
fn read_to_end_before<S: LocalHttpStream>(
    stream: &mut S,
    deadline: Instant,
) -> io::Result<Vec<u8>> {
    let mut response = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        remaining_before(deadline)?;
        let remaining_capacity = MAX_RESPONSE_BYTES + 1 - response.len();
        let read_capacity = buffer.len().min(remaining_capacity);
        match stream.read(&mut buffer[..read_capacity]) {
            Ok(0) => return Ok(response),
            Ok(read) => {
                response.extend_from_slice(&buffer[..read]);
                if response.len() > MAX_RESPONSE_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Coven response exceeded the byte limit",
                    ));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                wait_for_io(stream.as_raw_fd(), libc::POLLIN, deadline)?;
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(unix)]
fn connect_unix_before(path: &Path, deadline: Instant) -> io::Result<UnixStream> {
    let path = path.as_os_str().as_bytes();
    let mut address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    if path.is_empty() || path.contains(&0) || path.len() >= address.sun_path.len() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Coven socket path is invalid or too long",
        ));
    }
    address.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (target, byte) in address.sun_path.iter_mut().zip(path.iter().copied()) {
        *target = byte as libc::c_char;
    }
    let address_length = std::mem::offset_of!(libc::sockaddr_un, sun_path) + path.len() + 1;
    #[cfg(target_vendor = "apple")]
    {
        address.sun_len = address_length as u8;
    }

    let raw_fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if raw_fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let stream = unsafe { UnixStream::from_raw_fd(raw_fd) };
    let flags = unsafe { libc::fcntl(raw_fd, libc::F_GETFD) };
    if flags < 0 || unsafe { libc::fcntl(raw_fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    stream.set_nonblocking(true)?;

    let connected = unsafe {
        libc::connect(
            raw_fd,
            std::ptr::addr_of!(address).cast::<libc::sockaddr>(),
            address_length as libc::socklen_t,
        )
    };
    if connected < 0 {
        let error = io::Error::last_os_error();
        if !matches!(
            error.raw_os_error(),
            Some(code)
                if matches!(
                    code,
                    libc::EINPROGRESS | libc::EALREADY | libc::EWOULDBLOCK | libc::EINTR
                )
        ) {
            return Err(error);
        }
        wait_for_unix_connect(raw_fd, deadline)?;
    }
    remaining_before(deadline)?;
    Ok(stream)
}

#[cfg(unix)]
fn wait_for_unix_connect(raw_fd: RawFd, deadline: Instant) -> io::Result<()> {
    wait_for_io(raw_fd, libc::POLLOUT, deadline)?;
    let mut socket_error: libc::c_int = 0;
    let mut socket_error_length = std::mem::size_of_val(&socket_error) as libc::socklen_t;
    if unsafe {
        libc::getsockopt(
            raw_fd,
            libc::SOL_SOCKET,
            libc::SO_ERROR,
            std::ptr::addr_of_mut!(socket_error).cast(),
            std::ptr::addr_of_mut!(socket_error_length),
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    if socket_error == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(socket_error))
    }
}

#[cfg(unix)]
fn wait_for_io(raw_fd: RawFd, events: libc::c_short, deadline: Instant) -> io::Result<()> {
    loop {
        let remaining = remaining_before(deadline)?;
        let rounded_millis = remaining
            .as_millis()
            .saturating_add(u128::from(remaining.subsec_nanos() % 1_000_000 != 0));
        let timeout = rounded_millis.min(libc::c_int::MAX as u128) as libc::c_int;
        let mut descriptor = libc::pollfd {
            fd: raw_fd,
            events,
            revents: 0,
        };
        let ready = unsafe { libc::poll(std::ptr::addr_of_mut!(descriptor), 1, timeout) };
        if ready == 0 {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Coven exchange deadline elapsed",
            ));
        }
        if ready < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        remaining_before(deadline)?;
        if descriptor.revents & libc::POLLNVAL != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Coven socket descriptor is invalid",
            ));
        }
        return Ok(());
    }
}

#[cfg(unix)]
fn categorize_io_error(error: &io::Error, missing_is_unavailable: bool) -> CovenAdapterError {
    if matches!(
        error.kind(),
        io::ErrorKind::ConnectionRefused | io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    ) || (missing_is_unavailable && error.kind() == io::ErrorKind::NotFound)
    {
        CovenAdapterError::Unavailable
    } else {
        CovenAdapterError::Failed
    }
}

#[cfg(all(test, unix))]
fn parse_http_response(response: &[u8]) -> Result<Vec<u8>, HttpResponseError> {
    let parsed = parse_http_response_with_status(response)?;
    if !(200..=299).contains(&parsed.status) {
        return Err(HttpResponseError::Status(parsed.status));
    }
    Ok(parsed.body)
}

fn parse_http_response_with_status(response: &[u8]) -> Result<CovenApiResponse, HttpResponseError> {
    if response.len() > MAX_RESPONSE_BYTES {
        return Err(HttpResponseError::TooLarge);
    }

    let header_end = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or(HttpResponseError::Malformed)?;
    let header_bytes = &response[..header_end];
    if !header_bytes.is_ascii() {
        return Err(HttpResponseError::Malformed);
    }
    let header_block =
        std::str::from_utf8(header_bytes).map_err(|_| HttpResponseError::Malformed)?;
    let mut lines = header_block.split("\r\n");
    let status_line = lines.next().ok_or(HttpResponseError::Malformed)?;
    let mut status_parts = status_line.split_ascii_whitespace();
    let version = status_parts.next().ok_or(HttpResponseError::Malformed)?;
    let status_text = status_parts.next().ok_or(HttpResponseError::Malformed)?;
    if !matches!(version, "HTTP/1.0" | "HTTP/1.1")
        || status_text.len() != 3
        || !status_text.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(HttpResponseError::Malformed);
    }
    let status = status_text
        .parse::<u16>()
        .map_err(|_| HttpResponseError::Malformed)?;

    let mut content_lengths = Vec::new();
    let mut transfer_encodings = Vec::new();
    for line in lines {
        let (name, value) = parse_header_line(line)?;
        if name.eq_ignore_ascii_case("content-length") {
            for length in value.split(',') {
                let length = length.trim();
                if length.is_empty() || !length.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(HttpResponseError::Malformed);
                }
                content_lengths.push(
                    length
                        .parse::<usize>()
                        .map_err(|_| HttpResponseError::Malformed)?,
                );
            }
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            for encoding in value.split(',') {
                let encoding = encoding.trim();
                if encoding.is_empty() {
                    return Err(HttpResponseError::Malformed);
                }
                transfer_encodings.push(encoding.to_ascii_lowercase());
            }
        }
    }

    let content_length = match content_lengths.first().copied() {
        Some(first) if content_lengths.iter().all(|length| *length == first) => Some(first),
        Some(_) => return Err(HttpResponseError::Malformed),
        None => None,
    };
    if content_length.is_some() && !transfer_encodings.is_empty() {
        return Err(HttpResponseError::Malformed);
    }

    let body = &response[header_end + 4..];
    if !transfer_encodings.is_empty() {
        if transfer_encodings.as_slice() != ["chunked"] {
            return Err(HttpResponseError::Malformed);
        }
        let decoded = decode_chunked_body(body)?;
        return Ok(CovenApiResponse {
            status,
            body: decoded,
        });
    }

    if let Some(content_length) = content_length {
        if content_length > MAX_RESPONSE_BYTES {
            return Err(HttpResponseError::TooLarge);
        }
        if body.len() != content_length {
            return Err(HttpResponseError::Malformed);
        }
    }

    if body.len() > MAX_RESPONSE_BYTES {
        return Err(HttpResponseError::TooLarge);
    }
    Ok(CovenApiResponse {
        status,
        body: body.to_vec(),
    })
}

fn parse_header_line(line: &str) -> Result<(&str, &str), HttpResponseError> {
    if line.starts_with([' ', '\t']) {
        return Err(HttpResponseError::Malformed);
    }
    let (name, value) = line.split_once(':').ok_or(HttpResponseError::Malformed)?;
    if name.is_empty() || !name.bytes().all(is_http_token_byte) {
        return Err(HttpResponseError::Malformed);
    }
    Ok((name, value.trim_matches([' ', '\t'])))
}

fn is_http_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

fn decode_chunked_body(body: &[u8]) -> Result<Vec<u8>, HttpResponseError> {
    let mut position = 0;
    let mut decoded = Vec::new();

    loop {
        let line_end = find_crlf(body, position).ok_or(HttpResponseError::Malformed)?;
        let size_line = &body[position..line_end];
        if !size_line.is_ascii() {
            return Err(HttpResponseError::Malformed);
        }
        let size_line = std::str::from_utf8(size_line).map_err(|_| HttpResponseError::Malformed)?;
        let chunk_size = parse_chunk_size(size_line)?;
        position = line_end + 2;

        if chunk_size == 0 {
            loop {
                let trailer_end = find_crlf(body, position).ok_or(HttpResponseError::Malformed)?;
                let trailer = &body[position..trailer_end];
                position = trailer_end + 2;
                if trailer.is_empty() {
                    return (position == body.len())
                        .then_some(decoded)
                        .ok_or(HttpResponseError::Malformed);
                }
                if !trailer.is_ascii() {
                    return Err(HttpResponseError::Malformed);
                }
                let trailer =
                    std::str::from_utf8(trailer).map_err(|_| HttpResponseError::Malformed)?;
                parse_header_line(trailer)?;
            }
        }

        let decoded_length = decoded
            .len()
            .checked_add(chunk_size)
            .ok_or(HttpResponseError::TooLarge)?;
        if decoded_length > MAX_RESPONSE_BYTES {
            return Err(HttpResponseError::TooLarge);
        }
        let data_end = position
            .checked_add(chunk_size)
            .ok_or(HttpResponseError::Malformed)?;
        let terminator_end = data_end
            .checked_add(2)
            .ok_or(HttpResponseError::Malformed)?;
        if body.get(data_end..terminator_end) != Some(b"\r\n") {
            return Err(HttpResponseError::Malformed);
        }
        let chunk = body
            .get(position..data_end)
            .ok_or(HttpResponseError::Malformed)?;
        decoded.extend_from_slice(chunk);
        position = terminator_end;
    }
}

fn find_crlf(bytes: &[u8], start: usize) -> Option<usize> {
    bytes
        .get(start..)?
        .windows(2)
        .position(|window| window == b"\r\n")
        .map(|offset| start + offset)
}

fn parse_chunk_size(line: &str) -> Result<usize, HttpResponseError> {
    let (size, extensions) = line
        .split_once(';')
        .map_or((line, None), |(size, extensions)| (size, Some(extensions)));
    let size = size.trim_end_matches([' ', '\t']);
    if size.is_empty() || !size.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(HttpResponseError::Malformed);
    }
    if let Some(extensions) = extensions {
        validate_chunk_extensions(extensions)?;
    }
    usize::from_str_radix(size, 16).map_err(|_| HttpResponseError::Malformed)
}

fn validate_chunk_extensions(extensions: &str) -> Result<(), HttpResponseError> {
    for extension in split_chunk_extensions(extensions)? {
        let extension = extension.trim_matches([' ', '\t']);
        let (name, value) = extension
            .split_once('=')
            .map_or((extension, None), |(name, value)| (name, Some(value)));
        let name = name.trim_end_matches([' ', '\t']);
        if name.is_empty() || !name.bytes().all(is_http_token_byte) {
            return Err(HttpResponseError::Malformed);
        }
        if let Some(value) = value {
            let value = value.trim_matches([' ', '\t']);
            let valid = !value.is_empty()
                && (value.bytes().all(is_http_token_byte) || is_valid_quoted_string(value));
            if !valid {
                return Err(HttpResponseError::Malformed);
            }
        }
    }
    Ok(())
}

fn split_chunk_extensions(extensions: &str) -> Result<Vec<&str>, HttpResponseError> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut quoted = false;
    let mut escaped = false;

    for (index, byte) in extensions.bytes().enumerate() {
        if quoted {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                quoted = false;
            }
        } else if byte == b'"' {
            quoted = true;
        } else if byte == b';' {
            parts.push(&extensions[start..index]);
            start = index + 1;
        }
    }

    if quoted || escaped {
        return Err(HttpResponseError::Malformed);
    }
    parts.push(&extensions[start..]);
    Ok(parts)
}

fn is_valid_quoted_string(value: &str) -> bool {
    let Some(inner) = value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
    else {
        return false;
    };
    let mut escaped = false;
    for byte in inner.bytes() {
        if escaped {
            if byte.is_ascii_control() && byte != b'\t' {
                return false;
            }
            escaped = false;
        } else if byte == b'\\' {
            escaped = true;
        } else if byte == b'"' || (byte.is_ascii_control() && byte != b'\t') {
            return false;
        }
    }
    !escaped
}

#[cfg(test)]
fn normalize_sessions(
    value: Value,
    requested_roots: &[PathBuf],
) -> Result<Vec<CovenSessionSummary>, String> {
    let project_scopes = default_project_scopes(requested_roots);
    normalize_sessions_with_scopes(value, requested_roots, &project_scopes)
}

fn default_project_scopes(requested_roots: &[PathBuf]) -> Vec<CovenProjectScope> {
    let union = requested_roots
        .iter()
        .map(|root| root.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    requested_roots
        .iter()
        .map(|root| CovenProjectScope {
            project_root: root.to_string_lossy().into_owned(),
            worktree_roots: union.clone(),
        })
        .collect()
}

fn normalize_sessions_with_scopes(
    value: Value,
    requested_roots: &[PathBuf],
    project_scopes: &[CovenProjectScope],
) -> Result<Vec<CovenSessionSummary>, String> {
    let sessions = match value {
        Value::Array(sessions) => sessions,
        Value::Object(mut envelope) => match envelope.remove("sessions") {
            Some(Value::Array(sessions)) => sessions,
            _ => {
                return Err(
                    "Coven sessions response must be a list or an object with a sessions list"
                        .to_string(),
                )
            }
        },
        _ => {
            return Err(
                "Coven sessions response must be a list or an object with a sessions list"
                    .to_string(),
            )
        }
    };

    let requested_roots = canonical_requested_roots(requested_roots);
    let project_scopes = canonical_project_scopes(project_scopes, &requested_roots);
    Ok(sessions
        .iter()
        .filter_map(|session| normalize_session(session, &project_scopes))
        .collect())
}

fn canonical_requested_roots(requested_roots: &[PathBuf]) -> HashMap<PathBuf, String> {
    let mut canonical_roots = HashMap::new();
    let mut seen = HashSet::new();
    for requested_root in requested_roots {
        let Ok(canonical_root) = requested_root.canonicalize() else {
            continue;
        };
        if !canonical_root.is_dir() || !seen.insert(canonical_root.clone()) {
            continue;
        }
        canonical_roots.insert(
            canonical_root,
            requested_root.to_string_lossy().into_owned(),
        );
    }
    canonical_roots
}

fn canonical_project_scopes(
    project_scopes: &[CovenProjectScope],
    requested_roots: &HashMap<PathBuf, String>,
) -> HashMap<PathBuf, CanonicalProjectScope> {
    let mut owner_scopes = Vec::new();
    for scope in project_scopes {
        let Ok(canonical_project_root) = Path::new(&scope.project_root).canonicalize() else {
            continue;
        };
        let Some(project_root) = requested_roots.get(&canonical_project_root) else {
            continue;
        };
        let mut canonical_scope = CanonicalProjectScope {
            project_root: project_root.clone(),
            owned_roots: HashSet::from([canonical_project_root.clone()]),
        };
        for worktree_root in &scope.worktree_roots {
            let Ok(canonical_worktree_root) = Path::new(worktree_root).canonicalize() else {
                continue;
            };
            if requested_roots.contains_key(&canonical_worktree_root) {
                canonical_scope.owned_roots.insert(canonical_worktree_root);
            }
        }
        owner_scopes.push((canonical_project_root, canonical_scope));
    }

    let mut canonical_scopes = HashMap::new();
    for (canonical_project_root, scope) in &owner_scopes {
        canonical_scopes.insert(canonical_project_root.clone(), scope.clone());
    }
    for (_, scope) in owner_scopes {
        for owned_root in &scope.owned_roots {
            canonical_scopes
                .entry(owned_root.clone())
                .or_insert_with(|| scope.clone());
        }
    }
    canonical_scopes
}

fn normalize_session(
    value: &Value,
    project_scopes: &HashMap<PathBuf, CanonicalProjectScope>,
) -> Option<CovenSessionSummary> {
    let fields = value.as_object()?;
    let id = required_string(fields, "id", "id")?;
    if !is_safe_session_id(id) {
        return None;
    }
    let project_root = required_string(fields, "projectRoot", "project_root")?;
    if project_root.is_empty() {
        return None;
    }
    let canonical_project_root = Path::new(project_root).canonicalize().ok()?;
    let project_scope = project_scopes.get(&canonical_project_root)?;

    let cwd = match optional_string(fields, "cwd", "cwd")? {
        Some(cwd) => {
            let canonical_cwd = Path::new(&cwd).canonicalize().ok()?;
            if !project_scope
                .owned_roots
                .iter()
                .any(|owned_root| canonical_cwd.starts_with(owned_root))
            {
                return None;
            }
            Some(canonical_cwd.to_string_lossy().into_owned())
        }
        None => None,
    };

    Some(CovenSessionSummary {
        id: id.to_string(),
        project_root: project_scope.project_root.clone(),
        cwd,
        labels: normalized_labels(fields)?,
        harness: optional_string(fields, "harness", "harness")?,
        model: optional_string(fields, "model", "model")?,
        current_task: optional_string(fields, "currentTask", "current_task")?,
        input_tokens: optional_javascript_safe_u64(fields, "inputTokens", "input_tokens"),
        output_tokens: optional_javascript_safe_u64(fields, "outputTokens", "output_tokens"),
        title: optional_string(fields, "title", "title")?,
        status: optional_string(fields, "status", "status")?,
        created_at: optional_string(fields, "createdAt", "created_at")?,
        updated_at: optional_string(fields, "updatedAt", "updated_at")?,
        archived_at: optional_string(fields, "archivedAt", "archived_at")?,
    })
}

fn normalized_labels(fields: &Map<String, Value>) -> Option<Vec<String>> {
    let Some(values) = fields.get("labels") else {
        return Some(Vec::new());
    };
    let values = values.as_array()?;
    if values.len() > 16 {
        return None;
    }

    let mut seen = HashSet::with_capacity(values.len());
    let mut labels = Vec::with_capacity(values.len());
    for value in values {
        let label = value.as_str()?;
        if !(1..=64).contains(&label.len())
            || !label.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-')
            })
            || !seen.insert(label)
        {
            return None;
        }
        labels.push(label.to_string());
    }
    Some(labels)
}

fn required_string<'a>(
    fields: &'a Map<String, Value>,
    camel_case: &str,
    snake_case: &str,
) -> Option<&'a str> {
    fields
        .get(camel_case)
        .or_else(|| fields.get(snake_case))?
        .as_str()
}

fn optional_string(
    fields: &Map<String, Value>,
    camel_case: &str,
    snake_case: &str,
) -> Option<Option<String>> {
    let Some(value) = fields.get(camel_case).or_else(|| fields.get(snake_case)) else {
        return Some(None);
    };
    if value.is_null() {
        return Some(None);
    }
    let value = value.as_str()?.trim();
    Some((!value.is_empty()).then(|| value.to_string()))
}

fn optional_javascript_safe_u64(
    fields: &Map<String, Value>,
    camel_case: &str,
    snake_case: &str,
) -> Option<u64> {
    fields
        .get(camel_case)
        .or_else(|| fields.get(snake_case))
        .and_then(Value::as_u64)
        .filter(|value| *value <= MAX_JAVASCRIPT_SAFE_INTEGER_U64)
}

#[cfg(test)]
#[cfg(all(test, unix))]
mod tests;
