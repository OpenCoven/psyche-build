//! Starting a PTY, and attaching to one that is already running.
//!
//! The second half of #197 slice 3's "start and attach", after `pty_cwd`
//! took working-directory resolution. This owns the reservation that makes a
//! restart safe, the launch validation that decides what may be executed, and
//! the four commands the front end calls.
//!
//! `PendingPtyStart` is the reason a same-identifier restart cannot race. It
//! reserves the thread identifier before anything is spawned and releases it
//! on drop, so a start that fails partway leaves nothing installed. Its `Drop`
//! is load-bearing rather than tidy-up.
//!
//! Launch validation is a security boundary, not a convenience.
//! `trusted_coven_executable` decides which binary may be executed and
//! `apply_launch_env` scrubs inherited environment — including `TMUX`, so a
//! pane started inside a multiplexer does not inherit its session.
//!
//! `native_launch_command` stayed in the crate root. It looks like launch
//! code, but its only caller is `native_sessions`, so it belongs to that
//! capability rather than this one.
//!
//! The module is `pty_launch` rather than `pty_start` because it defines a
//! command of that name. `app.rs` globs the crate root to build
//! `generate_handler!`, so a module and a command sharing an identifier
//! collide there, and the command name is part of the IPC contract.

use super::*;

#[derive(Debug)]
pub(crate) struct PendingPtyStart {
    pub(crate) token: PtySessionToken,
    completed: bool,
    attachment_workspace: Option<terminal_files::Workspace>,
}

impl PendingPtyStart {
    pub(crate) fn reserve(thread_id: &str) -> Result<Self, String> {
        let token = PTY_LIFECYCLES
            .lock()
            .reserve(thread_id)
            .map_err(|error| error.to_string())?;
        Ok(Self {
            token,
            completed: false,
            attachment_workspace: None,
        })
    }

    pub(crate) fn install(
        mut self,
        session: PtySession,
    ) -> Result<(PtySessionToken, InstallSessionOutcome<PtySession>), String> {
        let outcome = PTY_LIFECYCLES
            .lock()
            .install(&self.token, session)
            .map_err(|error| error.to_string())?;
        self.completed = true;
        Ok((self.token.clone(), outcome))
    }
}

impl Drop for PendingPtyStart {
    fn drop(&mut self) {
        if !self.completed {
            PTY_LIFECYCLES.lock().abort_start(&self.token);
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct StartOptions {
    pub thread_id: String,
    pub project_root: Option<String>,
    pub cwd: Option<String>,
    pub launch_kind: Option<String>,
    pub coven_session_id: Option<String>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    /// Extra environment variables on top of the inherited environment.
    pub env: Option<HashMap<String, String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PtyAttachOptions {
    pub thread_id: String,
    pub session_id: String,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    /// The main-window document that asked for this client.
    pub document: u64,
}

const ATTACH_DOCUMENT_REPLACED: &str = "the window reloaded while this pane was attaching";

/// The main-window document current now. `app_environment` reports it to the
/// page. The page-load hook bumps the authority's number and this registry
/// adopts it in one step on the main thread, where `app_environment` (a
/// synchronous command) also runs, so the two never disagree for a request.
pub(crate) fn current_main_document() -> u64 {
    ATTACH_CLIENTS.lock().document()
}

/// Refuses an attach that a replaced main-window document asked for.
pub(crate) fn admit_attach_document(document: u64) -> Result<(), String> {
    if ATTACH_CLIENTS.lock().document() != document {
        return Err(ATTACH_DOCUMENT_REPLACED.to_string());
    }
    Ok(())
}

pub(crate) fn prepare_pty_start(
    options: &StartOptions,
) -> Result<(PendingPtyStart, OpenedPtyCwd), String> {
    let thread_id = options.thread_id.clone();
    let mut pending_start = PendingPtyStart::reserve(&thread_id)?;
    let document = current_main_document();
    let project_root = options
        .project_root
        .as_deref()
        .ok_or_else(|| "projectRoot is required".to_string())?;
    let cwd = options.cwd.as_deref().unwrap_or(project_root);
    let resolved_cwd = open_pty_cwd(project_root, cwd)?;
    pending_start.attachment_workspace =
        terminal_files::Workspace::capture(&resolved_cwd, document);
    Ok((pending_start, resolved_cwd))
}

fn has_no_launch_env(env: Option<&HashMap<String, String>>) -> bool {
    env.map_or(true, HashMap::is_empty)
}

pub(crate) fn validate_coven_launch_with(
    options: &StartOptions,
    resolved_coven: Option<&str>,
) -> Result<(), String> {
    let Some(launch_kind) = options.launch_kind.as_deref() else {
        return Ok(());
    };
    if !matches!(launch_kind, "coven-code" | "coven-attach") {
        return Err(format!("unsupported launch kind: {launch_kind}"));
    }

    trusted_coven_executable_with(options.command.as_deref(), resolved_coven)?;

    match launch_kind {
        "coven-code" => {
            if !has_no_launch_env(options.env.as_ref()) {
                return Err("coven-code does not accept launch environment entries".to_string());
            }
            if options.coven_session_id.is_some() {
                return Err("coven-code does not accept a session id".to_string());
            }
            match options.args.as_deref() {
                None | Some([]) => Ok(()),
                _ => Err("coven-code does not accept launch arguments".to_string()),
            }
        }
        "coven-attach" => {
            if !has_no_launch_env(options.env.as_ref()) {
                return Err("coven-attach does not accept launch environment entries".to_string());
            }
            let session_id = options
                .coven_session_id
                .as_deref()
                .ok_or_else(|| "coven-attach requires a session id".to_string())?;
            if !is_safe_session_id(session_id) {
                return Err("coven-attach session id is unsafe".to_string());
            }
            match options.args.as_deref() {
                Some([verb, argument]) if verb == "attach" && argument == session_id => Ok(()),
                _ => Err(
                    "coven-attach requires exactly 'attach' and the validated session id"
                        .to_string(),
                ),
            }
        }
        _ => unreachable!("launch kind was checked above"),
    }
}

pub(crate) fn trusted_coven_executable_with(
    requested_coven: Option<&str>,
    resolved_coven: Option<&str>,
) -> Result<String, String> {
    let resolved_coven = resolved_coven.ok_or_else(|| "Coven executable not found".to_string())?;
    if requested_coven != Some(resolved_coven) {
        return Err("Coven launch command does not match the resolved executable".to_string());
    }
    Ok(resolved_coven.to_string())
}

#[cfg(target_os = "windows")]
pub(crate) fn trusted_coven_executable(requested_coven: &str) -> Result<String, String> {
    let resolved_coven = which_on_path("coven");
    trusted_coven_executable_with(Some(requested_coven), resolved_coven.as_deref())
}

fn validate_coven_launch(options: &StartOptions) -> Result<(), String> {
    let resolved_coven = which_on_path("coven");
    validate_coven_launch_with(options, resolved_coven.as_deref())
}

pub(crate) fn apply_launch_env(
    cmd: &mut CommandBuilder,
    env: Option<&HashMap<String, String>>,
    launch_kind: Option<&str>,
) {
    if let Some(extra_env) = env {
        for (key, value) in extra_env {
            // Empty-string values are treated as "unset this variable" so the
            // JS layer can scrub TMUX (which tmux uses to detect nesting).
            if value.is_empty() {
                cmd.env_remove(key);
            } else {
                cmd.env(key, value);
            }
        }
    }
    if matches!(launch_kind, Some("coven-code" | "coven-attach")) {
        cmd.env_remove(COVEN_SESSION_SOURCE);
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PtyExitEvent {
    pub thread_id: String,
    pub generation: u64,
    pub code: Option<i32>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PtyStartResult {
    generation: u64,
}

#[tauri::command]
pub(crate) async fn pty_start(
    webview: tauri::Webview,
    app: AppHandle,
    options: StartOptions,
) -> Result<PtyStartResult, String> {
    ensure_trusted_pty_caller(webview.label())?;
    match tauri::async_runtime::spawn_blocking(move || pty_start_blocking(app, options)).await {
        Ok(result) => result,
        Err(error) => Err(format!("failed to join PTY start task: {error}")),
    }
}

fn pty_start_blocking(app: AppHandle, options: StartOptions) -> Result<PtyStartResult, String> {
    pty_start_blocking_with_launch(app, options, None)
}

#[cfg(debug_assertions)]
pub(crate) fn pty_start_blocking_with_trusted_fixture(
    app: AppHandle,
    options: StartOptions,
    fixture_launch: platform::TrustedFixtureLaunch,
) -> Result<PtyStartResult, String> {
    pty_start_blocking_with_launch(app, options, Some(fixture_launch.into_descriptor()))
}

fn pty_start_blocking_with_launch(
    app: AppHandle,
    options: StartOptions,
    trusted_fixture_launch: Option<platform::LaunchDescriptor>,
) -> Result<PtyStartResult, String> {
    if crate::acceptance::active() {
        let (shell, args) = platform::default_shell();
        if options
            .command
            .as_ref()
            .is_some_and(|command| command != &shell)
            || options
                .args
                .as_ref()
                .is_some_and(|supplied| supplied != &args)
            || options.env.as_ref().is_some_and(|env| {
                env.iter()
                    .any(|(key, value)| key != "TMUX" || !value.is_empty())
            })
            || options.launch_kind.is_some()
        {
            return Err("acceptance PTY launch requires the clean local shell".into());
        }
    }
    let thread_id = options.thread_id.clone();
    let (pending_start, resolved_cwd) = prepare_pty_start(&options)?;
    validate_coven_launch(&options)?;

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: options.rows.unwrap_or(40),
            cols: options.cols.unwrap_or(120),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    let platform::LaunchDescriptor {
        command,
        args,
        env: launch_env,
    } = match trusted_fixture_launch {
        Some(fixture_launch) => fixture_launch,
        None => platform::pty_launch_descriptor(options.command, options.args)?,
    };
    let mut cmd = CommandBuilder::new(command);
    cmd.args(args);
    cmd.env("PATH", platform::augmented_path());
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("PSYCHE_TAURI", "1");
    cmd.env("PSYCHE_NATIVE_CONTAINER", "1");
    if std::env::var("LANG").is_err() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    if std::env::var("LC_ALL").is_err() {
        cmd.env("LC_ALL", "en_US.UTF-8");
    }
    apply_launch_env(
        &mut cmd,
        options.env.as_ref(),
        options.launch_kind.as_deref(),
    );
    // Always make sure TMUX is unset unless something downstream explicitly
    // wants it. Inheriting it from the Tauri parent process makes nested-tmux
    // checks misfire.
    cmd.env_remove("TMUX");
    cmd.env_remove("npm_config_prefix");
    cmd.env_remove("NPM_CONFIG_PREFIX");
    cmd.env_remove("PREFIX");
    for (key, value) in launch_env {
        cmd.env(key, value);
    }

    resolved_cwd.configure_command_cwd(&mut cmd)?;
    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(resolved_cwd);
    register_pty_client(app, thread_id, pending_start, pair, child, stock_pty_writer)
}

/// Creates the input writer for a PTY client. `register_pty_client` calls it
/// only after the spawned process is under its termination guard, so a failure
/// here never leaves that process running.
type PtyWriterFactory = fn(&dyn portable_pty::MasterPty) -> Result<Box<dyn Write + Send>, String>;

/// portable-pty's own writer, for a process whose input should see end-of-file
/// when the client goes away.
fn stock_pty_writer(master: &dyn portable_pty::MasterPty) -> Result<Box<dyn Write + Send>, String> {
    master.take_writer().map_err(|error| error.to_string())
}

/// The input writer for a `tmux attach` client.
///
/// portable-pty's own writer sends a newline and VEOF when it is dropped, so a
/// process reading the PTY sees end-of-input. For an attach client that is
/// destructive: the tmux server reads the client's terminal directly and can
/// still hold it while the client is torn down, so those two bytes reach the
/// durable session as Enter then Ctrl-D and end its shell. Detaching a client
/// must never type into the session, so attach clients write through a plain
/// duplicate of the master descriptor that closes without writing anything.
#[cfg(unix)]
pub(crate) fn attach_client_writer(
    master: &dyn portable_pty::MasterPty,
) -> Result<Box<dyn Write + Send>, String> {
    let descriptor = master
        .as_raw_fd()
        .ok_or_else(|| "PTY master did not expose its descriptor".to_string())?;
    let duplicate = duplicate_cloexec_fd(descriptor).map_err(|error| error.to_string())?;
    Ok(Box::new(std::fs::File::from(duplicate)))
}

#[cfg(not(unix))]
pub(crate) fn attach_client_writer(
    master: &dyn portable_pty::MasterPty,
) -> Result<Box<dyn Write + Send>, String> {
    stock_pty_writer(master)
}

trait PtyEventSink: Clone + Send + 'static {
    fn output(&self, payload: &crate::pty_transport::PtyDataBatchEvent) -> Result<(), String>;
    fn exit(&self, payload: PtyExitEvent);
}

impl PtyEventSink for AppHandle {
    fn output(&self, payload: &crate::pty_transport::PtyDataBatchEvent) -> Result<(), String> {
        self.emit("pty:data-batch", payload)
            .map_err(|error| error.to_string())
    }
    fn exit(&self, payload: PtyExitEvent) {
        let _ = self.emit("pty:exit", payload);
    }
}

fn register_pty_client(
    app: impl PtyEventSink,
    thread_id: String,
    pending_start: PendingPtyStart,
    pair: portable_pty::PtyPair,
    mut child: Box<dyn Child + Send + Sync>,
    take_writer: PtyWriterFactory,
) -> Result<PtyStartResult, String> {
    let spawn_time_unix_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let pid = child.process_id();
    let terminator = PtyProcessTerminator::from_spawned_child(child.as_ref(), pair.master.as_ref())
        .map_err(|error| error.to_string())?;
    let mut spawn_guard = PtySpawnTerminationGuard::new(terminator.clone());
    let (mut reader, reader_cancellation) = prepare_pty_reader(pair.master.as_ref())?;
    let writer = take_writer(pair.master.as_ref())?;
    let generation = pending_start.token.generation;
    let pump = OutputPump::new_with_generation(thread_id.clone(), generation)
        .map_err(|e| e.to_string())?;
    let app_for_output = app.clone();
    pump.start_worker(move |payload| app_for_output.output(payload))
        .map_err(|e| e.to_string())?;

    let attachment_workspace = pending_start.attachment_workspace.clone();
    let (session_token, install_outcome) = pending_start.install(PtySession {
        attachment_workspace,
        master: Arc::new(Mutex::new(pair.master)),
        writer: Arc::new(Mutex::new(writer)),
        operation_lane: Arc::new(tokio::sync::Mutex::new(())),
        operation_admission: Arc::new(tokio::sync::Semaphore::new(2)),
        pump: pump.clone(),
        terminator: terminator.clone(),
        reader_cancellation: reader_cancellation.clone(),
        pid,
        spawn_time_unix_secs,
    })?;
    spawn_guard.disarm();

    let reader_pump = pump.clone();
    let (reader_done_tx, reader_done_rx) = std::sync::mpsc::sync_channel(1);
    #[cfg(windows)]
    let reader_cancellation_for_thread = reader_cancellation.clone();
    let data_thread = std::thread::spawn(move || {
        #[cfg(windows)]
        let reader_result = match reader_cancellation_for_thread.install_current_thread() {
            Ok(()) => pump_pty_reader(&mut reader, reader_pump),
            Err(error) => Err(format!(
                "failed to retain Windows PTY reader thread handle: {error}"
            )),
        };
        #[cfg(not(windows))]
        let reader_result = pump_pty_reader(&mut reader, reader_pump);
        let _ = reader_done_tx.send(reader_result);
    });

    let app_for_exit = app.clone();
    let exit_pump = pump;
    let exit_token = session_token.clone();
    let exit_terminator = terminator;
    std::thread::spawn(move || {
        let status = exit_terminator.wait_for_child(|| child.wait());
        let code = status.ok().map(|s| s.exit_code() as i32);
        let mut shutdown = PtyExitShutdown::new(
            exit_token.clone(),
            exit_pump,
            exit_terminator,
            reader_cancellation,
            reader_done_rx,
            data_thread,
        );
        let outcome = coordinate_exit_shutdown(&mut shutdown, EXIT_DRAIN_TIMEOUT);
        if outcome == ExitShutdownOutcome::TimedOut {
            let snapshot = shutdown.pump.snapshot();
            log::warn!(
                "PTY output shutdown timed out for '{}' with {} pending bytes, \
                 prepared={}, {} in-flight batches, and {} blocked producers",
                snapshot.thread_id,
                snapshot.pending_bytes,
                snapshot.prepared,
                snapshot.in_flight_batches,
                snapshot.blocked_producers,
            );
        }
        RECENT_PTY_SNAPSHOTS.lock().insert(FinalOutputPumpSnapshot {
            key: TransportSessionKey::new(exit_token.thread_id.clone(), exit_token.generation),
            outcome,
            transport: shutdown.pump.snapshot(),
        });
        if shutdown.exit_event_allowed
            && ATTACH_CLIENTS
                .lock()
                .report_exit(&exit_token.thread_id, exit_token.generation)
        {
            app_for_exit.exit(PtyExitEvent {
                thread_id: exit_token.thread_id.clone(),
                generation: exit_token.generation,
                code,
            });
        }
        // Timeout cleanup has its own bounded budget, so it must happen only after
        // observers receive the exit. If reader or worker cleanup is still
        // incomplete, give it one final bounded retry. If cancellation still
        // cannot quiesce a thread, detach its handle after the cancelled pump
        // has been sealed and release the lifecycle entry; the pump rejects
        // late old-generation output before a new session can reuse the id.
        if outcome == ExitShutdownOutcome::TimedOut {
            if !shutdown.finish_terminated_threads(EXIT_TERMINATION_CLEANUP_TIMEOUT) {
                std::thread::spawn(move || {
                    let mut shutdown = shutdown;
                    if !shutdown.finish_terminated_threads(EXIT_TERMINATION_CLEANUP_TIMEOUT) {
                        shutdown.abandon_terminated_threads();
                    }
                    finish_pty_lifecycle(&shutdown);
                });
                return;
            }
        }
        if shutdown.exit_event_allowed {
            PTY_LIFECYCLES.lock().finish_exit(&exit_token);
        }
    });

    if let InstallSessionOutcome::StopImmediately(session) = install_outcome {
        let termination = terminate_pty_session(session)
            .map(|outcome| format!("{outcome:?}"))
            .unwrap_or_else(|error| error);
        return Err(format!(
            "thread '{}' generation {} was stopped during start ({termination})",
            session_token.thread_id, session_token.generation
        ));
    }

    Ok(PtyStartResult {
        generation: session_token.generation,
    })
}

#[tauri::command]
pub(crate) async fn pty_attach(
    webview: tauri::Webview,
    app: AppHandle,
    options: PtyAttachOptions,
) -> Result<PtyStartResult, String> {
    ensure_trusted_pty_caller(webview.label())?;
    // The page that asked names its own document (see
    // `NativeProjectAuthority::main_document`). A request from a replaced page
    // is refused here, or, if the reload lands while it attaches, when the
    // client is recorded.
    let document = options.document;
    admit_attach_document(document)?;
    match tauri::async_runtime::spawn_blocking(move || {
        validate_pty_thread_id(&options.thread_id)?;
        let socket = native_sessions::native_socket_path()?;
        pty_attach_blocking(app, options, document, &socket)
    })
    .await
    {
        Ok(result) => result,
        Err(error) => Err(format!("failed to join PTY attach task: {error}")),
    }
}

fn pty_attach_blocking(
    app: impl PtyEventSink,
    options: PtyAttachOptions,
    document: u64,
    socket: &std::path::Path,
) -> Result<PtyStartResult, String> {
    let attach_args = native_sessions::build_attach_args(socket, &options.session_id)?;
    let mut pending_start = PendingPtyStart::reserve(&options.thread_id)?;
    pending_start.attachment_workspace =
        terminal_files::take(&options.session_id, &options.thread_id, document);
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: options.rows.unwrap_or(40),
            cols: options.cols.unwrap_or(120),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| error.to_string())?;
    let tmux = which_on_path("tmux")
        .ok_or_else(|| "tmux is unavailable; install tmux and restart Psyche".to_string())?;
    let mut command = CommandBuilder::new(tmux);
    command.args(attach_args);
    command.env("PATH", platform::augmented_path());
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env_remove("TMUX");
    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| error.to_string())?;
    let thread_id = options.thread_id.clone();
    let result = register_pty_client(
        app,
        options.thread_id,
        pending_start,
        pair,
        child,
        attach_client_writer,
    )?;
    if !ATTACH_CLIENTS
        .lock()
        .record(document, &thread_id, result.generation)
    {
        // The document that asked for this client was replaced while it
        // attached: no page will ever show it, and the new document must be
        // able to attach the same session.
        release_attach_clients(vec![(thread_id, result.generation)]);
        return Err(ATTACH_DOCUMENT_REPLACED.to_string());
    }
    Ok(result)
}

/// The `tmux attach` clients that belong to the main window's current
/// document, keyed by thread identifier and PTY generation. A raw `pty_start`
/// process is the user's work itself and is never listed here.
///
/// A new main document (a reload) adopts the authority's new document number
/// as `document` and takes every current client in one step under this lock,
/// so an attach that finishes later can tell that its document is gone. Clients released that way are remembered
/// until they exit, and their exit is not reported: it belongs to no page, and
/// reaching the new page while that page re-attaches the same thread would
/// read as the new client failing.
#[derive(Default)]
pub(crate) struct AttachClients {
    document: u64,
    current: HashMap<String, u64>,
    released: HashSet<(String, u64)>,
}

impl AttachClients {
    pub(crate) fn document(&self) -> u64 {
        self.document
    }

    /// A new main document begins: returns the previous document's clients,
    /// which the caller must release.
    pub(crate) fn begin_document(&mut self, document: u64) -> Vec<(String, u64)> {
        self.document = document;
        let previous: Vec<(String, u64)> = self.current.drain().collect();
        self.released.extend(previous.iter().cloned());
        previous
    }

    /// Records a client attached on behalf of `document`. Returns false, and
    /// marks the client released, when that document has since been replaced.
    pub(crate) fn record(&mut self, document: u64, thread_id: &str, generation: u64) -> bool {
        if self.document == document {
            self.current.insert(thread_id.to_string(), generation);
            true
        } else {
            self.released.insert((thread_id.to_string(), generation));
            false
        }
    }

    /// Called once as a PTY exits: whether its exit is reported to the page.
    pub(crate) fn report_exit(&mut self, thread_id: &str, generation: u64) -> bool {
        if self.current.get(thread_id) == Some(&generation) {
            self.current.remove(thread_id);
        }
        !self.released.remove(&(thread_id.to_string(), generation))
    }

    /// A released client turned out to have exited already; nothing will
    /// report it, so stop remembering it.
    fn forget_released(&mut self, thread_id: &str, generation: u64) {
        self.released.remove(&(thread_id.to_string(), generation));
    }
}

pub(crate) static ATTACH_CLIENTS: Lazy<Mutex<AttachClients>> =
    Lazy::new(|| Mutex::new(AttachClients::default()));

/// Ends attach clients whose document is gone. The tmux sessions they display
/// keep running; only each client's own process group is signalled. A stale
/// generation (an identifier reused by a newer PTY) is refused by the
/// lifecycle's generation check and left alone.
pub(crate) fn release_attach_clients(clients: Vec<(String, u64)>) -> usize {
    let mut released = 0;
    for (thread_id, generation) in clients {
        let action = PTY_LIFECYCLES.lock().stop(&thread_id, Some(generation));
        match action {
            Ok(StopSessionOutcome::Terminate { session, .. }) => {
                if terminate_pty_session(session).is_ok() {
                    released += 1;
                }
            }
            Ok(StopSessionOutcome::RecordedDuringStart { .. }) => released += 1,
            // Its exit is still to come, and stays unreported.
            Err(PtyLifecycleError::AlreadyStopping { .. }) => {}
            Err(_) => ATTACH_CLIENTS
                .lock()
                .forget_released(&thread_id, generation),
        }
    }
    released
}

#[cfg(all(test, unix))]
mod reload_integration_tests {
    use super::*;
    use std::process::Command;

    struct Server(std::path::PathBuf);

    impl Server {
        fn run(&self, args: &[&str]) -> String {
            let output = Command::new("tmux")
                .arg("-S")
                .arg(&self.0)
                .args(args)
                .env_remove("TMUX")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "tmux failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap()
        }
    }

    impl Drop for Server {
        fn drop(&mut self) {
            let _ = Command::new("tmux")
                .arg("-S")
                .arg(&self.0)
                .arg("kill-server")
                .output();
        }
    }

    #[test]
    #[ignore = "requires a real tmux executable"]
    fn reload_during_real_tmux_attach_preserves_the_session() {
        let _serial = crate::workspace_panel_tests::ATTACH_CLIENT_TEST.lock();
        let temp = tempfile::Builder::new()
            .prefix("pty-race-")
            .tempdir_in("/tmp")
            .unwrap();
        let server = Server(temp.path().join("tmux.sock"));
        let id = "reload-in-flight";
        let target = native_sessions::session_name(id).unwrap();
        server.run(&[
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-s",
            &target,
            "sleep 120",
        ]);
        let pane = || {
            server.run(&[
                "display-message",
                "-p",
                "-t",
                &target,
                "#{pane_id}:#{pane_pid}",
            ])
        };
        let original = pane();
        #[derive(Clone)]
        struct Events;
        impl PtyEventSink for Events {
            fn output(&self, _: &crate::pty_transport::PtyDataBatchEvent) -> Result<(), String> {
                Ok(())
            }
            fn exit(&self, _: PtyExitEvent) {}
        }
        let mut clients = ATTACH_CLIENTS.lock();
        let document = clients.document();
        let socket = server.0.clone();
        // Holding the registry lock stops the real worker from publishing its
        // generation. Wait until tmux sees the client before retiring its page.
        let attach = std::thread::spawn(move || {
            let options = PtyAttachOptions {
                thread_id: id.into(),
                session_id: id.into(),
                cols: None,
                rows: None,
                document,
            };
            pty_attach_blocking(Events, options, document, &socket)
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while server
            .run(&["list-clients", "-t", &target])
            .trim()
            .is_empty()
        {
            assert!(
                !attach.is_finished() && std::time::Instant::now() < deadline,
                "no in-flight tmux client"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let previous = clients.begin_document(document + 1);
        drop(clients);
        release_attach_clients(previous);
        assert_eq!(
            attach.join().unwrap().err().as_deref(),
            Some(ATTACH_DOCUMENT_REPLACED)
        );
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !server
            .run(&["list-clients", "-t", &target])
            .trim()
            .is_empty()
        {
            assert!(
                std::time::Instant::now() < deadline,
                "stale tmux client survived reload"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(pane(), original);
    }
}
