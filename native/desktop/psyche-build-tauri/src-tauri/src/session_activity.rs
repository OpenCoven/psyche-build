//! What each native session is running: an agent CLI the app knows, a shell at
//! its prompt, or something else. tmux names the terminals and `ps` lists what
//! runs in them. Command lines can carry secrets, so they are read here and go no
//! further: the page gets a name from a fixed list.

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// Program and package names, by the agent they belong to.
const AGENTS: &[(&str, &[&str])] = &[
    ("coven", &["coven", "coven-code"]),
    ("codex", &["codex"]),
    ("claude", &["claude", "claude-code"]),
    ("agy", &["agy", "antigravity", "antigravity-cli"]),
    ("grok", &["grok", "grok-build", "grok-cli"]),
    ("opencode", &["opencode", "opencode-ai"]),
    ("hermes", &["hermes", "hermes-agent"]),
    ("openclaw", &["openclaw"]),
    ("copilot", &["copilot"]),
    ("gemini", &["gemini", "gemini-cli"]),
    ("cursor", &["cursor-agent"]),
    ("amp", &["amp"]),
    ("cline", &["cline"]),
    ("qwen", &["qwen", "qwen-code"]),
    ("pi", &["pi", "pi-coding-agent"]),
    ("goose", &["goose"]),
    ("kimi", &["kimi", "kimi-cli"]),
];
const SHELLS: &[&str] = &[
    "zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "pwsh",
];
/// Interpreter options that take the next word as their value.
const VALUE_OPTIONS: &[&str] = &["-r", "--require", "--import", "--loader", "-W", "-X", "-o"];

const MAX_TITLE_CHARS: usize = 256;
/// For one lookup, with everything it runs. It is there for a program that
/// hangs: on a very busy computer `ps` alone can take more than ten seconds.
const LOOKUP_LIMIT: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSessionActivity {
    pub(crate) id: String,
    pub(crate) agent: Option<&'static str>,
    /// A change invalidates pending input. Never an authorization to write.
    pub(crate) foreground_token: Option<String>,
    /// The shell itself is in front, waiting for a command.
    pub(crate) at_prompt: bool,
    pub(crate) cwd: Option<String>,
    /// What an agent calls its work. A shell's title is left out: it can be the
    /// command line it runs.
    pub(crate) title: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct Terminal {
    id: String,
    tty: String,
    cwd: String,
    title: Option<String>,
    /// Scrolled back in tmux: the cursor sits over old output, not the prompt.
    browsing: bool,
}

#[derive(Debug, PartialEq, Eq)]
struct Process {
    pid: i32,
    group: i32,
    foreground: i32,
    tty: String,
    command: String,
}

fn build_terminals_args(socket: &Path) -> Vec<String> {
    vec![
        "-S".into(),
        socket.to_string_lossy().into_owned(),
        // Paths outside ASCII come back as underscores without it.
        "-u".into(),
        "list-panes".into(),
        "-a".into(),
        "-F".into(),
        // The title and the path each follow their length in bytes: both can
        // hold a space or a newline, and must not read as another record. A
        // terminal nobody has titled is titled with the host's name.
        "#{session_name} #{window_active}#{pane_active} #{pane_in_mode} #{pane_tty} \
         #{||:#{==:#{pane_title},#{host}},#{==:#{pane_title},#{host_short}}} \
         #{n:pane_title} #{pane_title} #{n:pane_current_path} #{pane_current_path}"
            .into(),
    ]
}

fn parse_terminals(output: &[u8]) -> Vec<Terminal> {
    let mut terminals = Vec::new();
    let mut rest = output;
    while !rest.is_empty() {
        // After a record that does not parse, nothing shows where the next one
        // starts, so none of the rest is trusted.
        let Some((terminal, tail)) = next_terminal(rest) else {
            break;
        };
        terminals.extend(terminal);
        rest = tail;
    }
    terminals
}

/// Five fields, the title and the path, then a newline.
fn next_terminal(input: &[u8]) -> Option<(Option<Terminal>, &[u8])> {
    let mut fields = [""; 5];
    let mut rest = input;
    for field in &mut fields {
        (*field, rest) = next_field(rest)?;
    }
    let (title, rest) = next_text(rest, b' ')?;
    let (path, rest) = next_text(rest, b'\n')?;
    Some((terminal_from(&fields, title, path), rest))
}

fn next_field(input: &[u8]) -> Option<(&str, &[u8])> {
    let end = input.iter().position(|&byte| byte == b' ')?;
    let value = &input[..end];
    if value.contains(&b'\n') {
        return None;
    }
    Some((std::str::from_utf8(value).ok()?, &input[end + 1..]))
}

/// Text after its length in bytes, up to the byte that must follow it.
fn next_text(input: &[u8], terminator: u8) -> Option<(&[u8], &[u8])> {
    let (length, rest) = next_field(input)?;
    let length: usize = length.parse().ok()?;
    if rest.get(length) != Some(&terminator) {
        return None;
    }
    Some((&rest[..length], &rest[length + 1..]))
}

fn terminal_from(fields: &[&str; 5], title: &[u8], path: &[u8]) -> Option<Terminal> {
    let id = crate::native_sessions::session_id_from_name(fields[0])?;
    if fields[1] != "11" {
        return None;
    }
    let browsing = fields[2] != "0";
    let tty = fields[3].strip_prefix("/dev/")?.to_string();
    let name = tty
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'/');
    (name && !tty.is_empty()).then(|| Terminal {
        id,
        tty,
        cwd: String::from_utf8(path.to_vec()).unwrap_or_default(),
        title: (fields[4] == "0").then(|| plain_title(title)).flatten(),
        browsing,
    })
}

/// A title on one line and of a bounded length. The page decides what to show.
fn plain_title(title: &[u8]) -> Option<String> {
    let title = String::from_utf8_lossy(title)
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .take(MAX_TITLE_CHARS)
        .collect::<String>();
    let title = title.trim();
    (!title.is_empty()).then(|| title.to_string())
}

/// Some shells title the terminal with the command they are about to run.
fn is_agent_command(title: &str) -> bool {
    let words = title
        .split_whitespace()
        .skip_while(|word| word.contains('='))
        .collect::<Vec<_>>();
    // An agent that writes its own name does so with a capital.
    words
        .first()
        .is_some_and(|word| word.contains('/') || *word == word.to_lowercase())
        && match_agent(&words.join(" "), AgentUse::FilterTitle).is_some()
}

fn parse_processes(output: &str) -> Vec<Process> {
    output
        .lines()
        .filter_map(|line| {
            let mut rest = line;
            let mut field = || {
                rest = rest.trim_start();
                let end = rest.find(' ').unwrap_or(rest.len());
                let (value, tail) = rest.split_at(end);
                rest = tail;
                value
            };
            Some(Process {
                pid: field().parse().ok()?,
                group: field().parse().ok()?,
                foreground: field().parse().ok()?,
                tty: field().to_string(),
                command: rest.trim().to_string(),
            })
        })
        .collect()
}

/// `/opt/homebrew/bin/Codex.js` is `codex`, and a login shell's `-zsh` is `zsh`.
fn program_name(word: &str) -> String {
    let name = word.rsplit('/').next().unwrap_or(word);
    let name = name.trim_start_matches('-').to_ascii_lowercase();
    for extension in [".js", ".mjs", ".cjs", ".py", ".exe"] {
        if let Some(stem) = name.strip_suffix(extension) {
            return stem.to_string();
        }
    }
    name
}

/// The npm package a script belongs to, for launchers called `cli.js` or `index.js`.
fn package_name(script: &str) -> Option<String> {
    let inside = script.rsplit_once("/node_modules/")?.1;
    let mut parts = inside.split('/');
    let first = parts.next()?;
    let name = if first.starts_with('@') {
        parts.next()?
    } else {
        first
    };
    Some(name.to_ascii_lowercase())
}

fn known_agent(name: &str) -> Option<&'static str> {
    AGENTS
        .iter()
        .find(|(_, names)| names.contains(&name))
        .map(|(agent, _)| *agent)
}

fn is_interpreter(name: &str) -> bool {
    matches!(name, "node" | "bun" | "deno" | "uv" | "npx" | "bunx")
        || name.starts_with("python")
        || SHELLS.contains(&name)
}

// Keep filtering ambiguous command titles even when the evidence is too weak
// to give a session an agent badge or use its topic for automatic naming.
#[derive(PartialEq)]
enum AgentUse {
    Session,
    FilterTitle,
}

fn agent_in(command: &str) -> Option<&'static str> {
    match_agent(command, AgentUse::Session)
}

fn match_agent(command: &str, usage: AgentUse) -> Option<&'static str> {
    let mut words = command.split_whitespace();
    let program = words.next()?;
    let name = program_name(program);
    if let Some(agent) = known_agent(&name) {
        return Some(agent);
    }
    // Claude's installer keeps each release in a file named by its version.
    if name.starts_with(|first: char| first.is_ascii_digit()) {
        let (owner, version) = program.rsplit_once("/versions/")?;
        let agent = known_agent(&program_name(owner))?;
        if usage == AgentUse::Session && agent == "claude" {
            let mut parts = version.split('.');
            for _ in 0..3 {
                let part = parts.next()?;
                if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
            }
            if parts.next().is_some() {
                return None;
            }
        }
        return Some(agent);
    }
    if !is_interpreter(&name) {
        return None;
    }
    let node_script = matches!(name.as_str(), "node" | "bun");
    // The first word that isn't an option is the script.
    let script = loop {
        let word = words.next()?;
        if word == "-c"
            || word == "-e"
            || (usage == AgentUse::Session
                && node_script
                && matches!(word, "--eval" | "--print" | "-p"))
        {
            return None;
        }
        if word == "-m" {
            let module = words.next()?.split('.').next()?;
            return known_agent(&module.to_ascii_lowercase().replace('_', "-"));
        }
        if VALUE_OPTIONS.contains(&word) {
            words.next()?;
        } else if !word.starts_with('-') && word != "run" {
            break word;
        }
    };
    let package_path = script
        .rsplit_once("/node_modules/")
        .map(|(_, path)| path)
        .or_else(|| script.strip_prefix("node_modules/"));
    if node_script {
        match package_path {
            Some("@anthropic-ai/claude-code/cli.js") => return Some("claude"),
            Some("@github/copilot/npm-loader.js") => return Some("copilot"),
            Some(path) if usage == AgentUse::FilterTitle => {
                for part in path.split('/') {
                    match part {
                        "claude-code" => return Some("claude"),
                        "copilot" => return Some("copilot"),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    let agent =
        known_agent(&program_name(script)).or_else(|| known_agent(&package_name(script)?))?;
    if usage == AgentUse::Session && node_script && matches!(agent, "claude" | "copilot") {
        // Only extensionless bin shims remain eligible outside the package
        // entrypoints above. A lookalike script can belong to any project.
        let bin = match package_path {
            Some(path) => path.strip_prefix(".bin/")?,
            None => script
                .rsplit_once("/bin/")
                .map(|(_, bin)| bin)
                .or_else(|| script.strip_prefix("bin/"))?,
        };
        if known_agent(bin) != Some(agent) {
            return None;
        }
    }
    Some(agent)
}

/// A shell with a script or `-c` to run is busy; with options alone it's waiting.
fn is_prompt(command: &str) -> bool {
    let mut words = command.split_whitespace();
    words
        .next()
        .is_some_and(|program| SHELLS.contains(&program_name(program).as_str()))
        && words.all(|word| word.starts_with('-') && word != "-c")
}

/// For each session with an agent in front: which process that is, and the
/// title that was already there when it was first seen.
#[derive(Default)]
struct SeenTitles {
    entries: HashMap<String, SeenTitle>,
    // Survives missing sessions and is serialized by the activity poll lock.
    last_token: u64,
    absent: std::collections::VecDeque<String>,
}

impl SeenTitles {
    // A partial listing is indistinguishable from a removed terminal. Retire
    // tokens immediately, but retain recent title suppression across gaps.
    const MAX_ABSENT: usize = 256;

    fn begin_poll(&mut self, terminals: &[Terminal]) {
        let present: HashSet<_> = terminals.iter().map(|t| t.id.as_str()).collect();
        self.absent.retain(|id| !present.contains(id.as_str()));
        for (id, entry) in &mut self.entries {
            if !present.contains(id.as_str()) {
                entry.foreground = None;
                if !self.absent.contains(id) {
                    self.absent.push_back(id.clone());
                }
            }
        }
        while self.absent.len() > Self::MAX_ABSENT {
            if let Some(id) = self.absent.pop_front() {
                self.entries.remove(&id);
            }
        }
    }

    fn retire_foreground(&mut self) {
        for entry in self.entries.values_mut() {
            entry.foreground = None;
        }
    }
}

struct SeenTitle {
    pid: i32,
    initial_title: Option<String>,
    foreground: Option<(&'static str, u64)>,
}

impl SeenTitle {
    fn new(pid: i32, title: Option<&str>) -> Self {
        Self {
            pid,
            initial_title: title.map(str::to_owned),
            foreground: None,
        }
    }

    // The entry resets on PID change. Also retire its token on a different
    // agent or an observation gap, without forgetting the suppressed title.
    fn observe(&mut self, agent: Option<&'static str>, last_token: &mut u64) -> Option<String> {
        if self.foreground.map(|(name, _)| name) != agent {
            self.foreground = agent.and_then(|name| {
                *last_token = last_token.checked_add(1)?;
                Some((name, *last_token))
            });
        }
        self.foreground.map(|(_, token)| format!("fg-{token:016x}"))
    }
}

/// The title, once it is known to be the agent's own. The one it started under
/// can be the shell's, which may spell out the command, so that one never counts.
/// An agent that sets one title before it is first seen, and never another, goes
/// without: there is no telling that title from the shell's.
fn own_title(
    seen: &mut SeenTitles,
    id: &str,
    agent: Option<i32>,
    title: Option<String>,
) -> Option<String> {
    let Some(agent) = agent else {
        seen.entries.remove(id);
        return None;
    };
    let before = seen
        .entries
        .entry(id.to_string())
        .or_insert_with(|| SeenTitle::new(agent, title.as_deref()));
    if before.pid != agent {
        *before = SeenTitle::new(agent, title.as_deref());
    }
    title.filter(|title| before.initial_title.as_ref() != Some(title) && !is_agent_command(title))
}

/// What runs in front on each terminal.
fn foreground(processes: &[Process]) -> HashMap<&str, Vec<&Process>> {
    let mut foreground: HashMap<&str, Vec<&Process>> = HashMap::new();
    for process in processes {
        if process.group == process.foreground {
            foreground.entry(&process.tty).or_default().push(process);
        }
    }
    for group in foreground.values_mut() {
        // Whoever was started first speaks for the rest: an agent runs tools, and
        // some of those are other agents.
        group.sort_by_key(|process| (process.pid != process.group, process.pid));
    }
    foreground
}

fn agent_of(group: &[&Process]) -> Option<(&'static str, i32)> {
    group
        .iter()
        .find_map(|process| Some((agent_in(&process.command)?, process.pid)))
}

/// `processes` were listed before the terminals were read and `after` once they
/// had been. Only an agent in front both times can have set the title between.
fn describe(
    terminals: Vec<Terminal>,
    processes: &[Process],
    after: &[Process],
    seen: &mut SeenTitles,
) -> Vec<NativeSessionActivity> {
    seen.begin_poll(&terminals);
    let foreground_after = foreground(after);
    let foreground = foreground(processes);
    terminals
        .into_iter()
        .map(|terminal| {
            let group = foreground
                .get(terminal.tty.as_str())
                .map(Vec::as_slice)
                .unwrap_or_default();
            let found = agent_of(group);
            // A process that quit or changed during the poll no longer owns the
            // badge or title. Wait for a fresh poll before offering shell input.
            let later = foreground_after
                .get(terminal.tty.as_str())
                .map(Vec::as_slice)
                .unwrap_or_default();
            let confirmed = found.filter(|candidate| agent_of(later) == Some(*candidate));
            let agent = confirmed.map(|(agent, _)| agent);
            // Keep the original shell title suppressed across an incomplete
            // second sample, even though this poll cannot publish a title.
            let process = found.map(|(_, process)| process);
            // Missing foreground evidence is not a confirmed shell return.
            let title = if group.is_empty() {
                None
            } else {
                own_title(seen, &terminal.id, process, terminal.title)
                    .filter(|_| confirmed.is_some())
            };
            let foreground_token = seen
                .entries
                .get_mut(&terminal.id)
                .and_then(|entry| entry.observe(agent, &mut seen.last_token));
            NativeSessionActivity {
                id: terminal.id,
                agent,
                foreground_token,
                at_prompt: found.is_none()
                    && !terminal.browsing
                    && group.len() == 1
                    && group == later
                    && is_prompt(group[0].command.as_str()),
                cwd: Path::new(&terminal.cwd)
                    .is_absolute()
                    .then_some(terminal.cwd),
                title,
            }
        })
        .collect()
}

/// Programs that were stopped and have not ended yet.
static ENDING: AtomicUsize = AtomicUsize::new(0);

/// What a program prints, unless it has not ended by the deadline: then it is
/// stopped. Waiting for that is left to a thread, because the system cannot
/// always stop one, and the caller must not wait for it. Starting the program
/// is not covered by the deadline.
fn output_before(mut command: Command, name: &str, deadline: Instant) -> Result<Output, String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("failed to run {name}: {error}"))?;
    let (sender, receiver) = std::sync::mpsc::channel();
    if let Some(mut output) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut stdout = Vec::new();
            let _ = sender.send(output.read_to_end(&mut stdout).map(|_| stdout));
        });
    }
    let answer = receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    while answer.is_ok() && Instant::now() < deadline {
        match child.try_wait() {
            Ok(None) => std::thread::sleep(Duration::from_millis(5)),
            Ok(Some(status)) => {
                let stdout = answer
                    .unwrap_or_else(|_| Ok(Vec::new()))
                    .map_err(|error| format!("failed to read from {name}: {error}"))?;
                return Ok(Output {
                    status,
                    stdout,
                    stderr: Vec::new(),
                });
            }
            Err(_) => break,
        }
    }
    let _ = child.kill();
    ENDING.fetch_add(1, Ordering::SeqCst);
    std::thread::spawn(move || {
        let _ = child.wait();
        ENDING.fetch_sub(1, Ordering::SeqCst);
    });
    Err(format!("{name} took too long"))
}

/// Every process, kept only when it runs on one of these terminals. Asking `ps`
/// for the terminals by name fails as a whole when one of them has just
/// closed, which would hide all the others.
#[cfg(unix)]
fn list_processes(deadline: Instant) -> Result<String, String> {
    let mut command = Command::new("/bin/ps");
    command.args(["-A", "-ww", "-o", "pid=,pgid=,tpgid=,tty=,command="]);
    let output = output_before(command, "ps", deadline)?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn processes_on(output: &str, terminals: &[Terminal]) -> Vec<Process> {
    let ttys = terminals
        .iter()
        .map(|terminal| terminal.tty.as_str())
        .collect::<HashSet<_>>();
    parse_processes(output)
        .into_iter()
        .filter(|process| ttys.contains(process.tty.as_str()))
        .collect()
}

#[cfg(not(unix))]
fn list_processes(_deadline: Instant) -> Result<String, String> {
    Ok(String::new())
}

fn read_session_activity() -> Result<Vec<NativeSessionActivity>, String> {
    static SEEN_TITLES: Lazy<Mutex<SeenTitles>> = Lazy::new(Mutex::default);
    let mut seen = SEEN_TITLES.lock();
    let result = sample_session_activity(&mut seen);
    if result.is_err() {
        seen.retire_foreground();
    }
    result
}

fn sample_session_activity(seen: &mut SeenTitles) -> Result<Vec<NativeSessionActivity>, String> {
    // One that cannot be stopped must not gain another with every lookup.
    if ENDING.load(Ordering::SeqCst) > 0 {
        return Err("an earlier lookup has not ended".into());
    }
    let deadline = Instant::now() + LOOKUP_LIMIT;
    // The processes come first. A title read before them could still be the
    // prompt's, and the command's would then look like one the agent set.
    let listing = list_processes(deadline)?;
    let socket = crate::native_sessions::native_socket_path()?;
    let tmux = crate::native_sessions::tmux_command(build_terminals_args(&socket))?;
    let output = output_before(tmux, "tmux", deadline)?;
    // No server means no sessions, which is an answer too.
    let terminals = if output.status.success() {
        parse_terminals(&output.stdout)
    } else {
        Vec::new()
    };
    if terminals.is_empty() {
        return Ok(describe(terminals, &[], &[], seen));
    }
    let processes = processes_on(&listing, &terminals);
    // Both agent titles and shell completion depend on the foreground
    // process remaining in place while tmux is queried.
    let after = if processes.iter().any(|process| {
        process.group == process.foreground
            && (agent_in(&process.command).is_some() || is_prompt(&process.command))
    }) {
        processes_on(&list_processes(deadline).unwrap_or_default(), &terminals)
    } else {
        Vec::new()
    };
    Ok(describe(terminals, &processes, &after, seen))
}

#[tauri::command]
pub(crate) async fn native_session_activity(
    webview: tauri::Webview,
) -> Result<Vec<NativeSessionActivity>, String> {
    crate::native_sessions::ensure_trusted_caller(webview.label())?;
    crate::native_sessions::tmux_off_main_thread(read_session_activity).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_agents_however_they_were_started() {
        for (command, agent) in [
            ("claude --dangerously-skip-permissions", "claude"),
            (
                "/Users/sam/.local/share/claude/versions/2.1.352 -r",
                "claude",
            ),
            (
                "node /opt/lib/node_modules/@anthropic-ai/claude-code/cli.js",
                "claude",
            ),
            ("codex --yolo", "codex"),
            (
                "node --max-old-space-size=4096 /opt/homebrew/bin/codex resume",
                "codex",
            ),
            ("coven tui", "coven"),
            (
                "node /opt/lib/node_modules/@opencoven/cli/bin/coven.js",
                "coven",
            ),
            (
                "/opt/homebrew/Caskroom/antigravity-cli/1.5/antigravity",
                "agy",
            ),
            ("/bin/bash /opt/homebrew/bin/agy", "agy"),
            ("grok", "grok"),
            ("/usr/local/bin/opencode", "opencode"),
            (
                "/Users/sam/.hermes/venv/bin/python3 /Users/sam/.local/bin/hermes chat",
                "hermes",
            ),
            ("Python -m hermes_agent.cli", "hermes"),
            (
                "node -r ./hook.js /opt/lib/node_modules/openclaw/dist/index.js",
                "openclaw",
            ),
            (
                "node /opt/lib/node_modules/@github/copilot/npm-loader.js",
                "copilot",
            ),
            (
                "node /opt/lib/node_modules/@google/gemini-cli/dist/index.js",
                "gemini",
            ),
        ] {
            assert_eq!(agent_in(command), Some(agent), "{command}");
        }
    }

    #[test]
    fn claude_lookalikes_are_neither_session_names_nor_safe_titles() {
        for command in [
            "node ./tools/claude.js",
            "node ./tools/claude",
            "node --eval claude",
            "node --print claude",
            "node -p claude",
            "/Applications/Node/bin/node ./tools/claude.js",
            "node node_modules/@other/claude-code/task.js",
            "node /opt/node_modules/@other/claude-code/task.js",
            "node /opt/node_modules/@anthropic-ai/claude-code/test.js",
            "/opt/claude/versions/2notes",
            "/opt/claude/versions/2.1.3.js",
        ] {
            assert_eq!(agent_in(command), None, "{command}");
            assert!(is_agent_command(command), "{command}");
        }
        for command in [
            "zsh /opt/bin/claude",
            "node /opt/bin/claude",
            "/Applications/Node/bin/node node_modules/@anthropic-ai/claude-code/cli.js",
            "/Applications/claude/versions/2.1.358",
            "node /opt/node_modules/.bin/claude",
            "node node_modules/@anthropic-ai/claude-code/cli.js",
            "node --require ./hook.js /opt/node_modules/@anthropic-ai/claude-code/cli.js",
            "/opt/claude/versions/2.1.358",
        ] {
            assert_eq!(agent_in(command), Some("claude"), "{command}");
            assert!(is_agent_command(command), "{command}");
        }
        assert!(!is_agent_command("Claude Code"));
    }

    #[test]
    fn copilot_script_badges_require_a_known_launcher_but_titles_stay_filtered() {
        for command in [
            "node ./tools/copilot.js",
            "bun ./tools/copilot",
            "node /opt/node_modules/@other/copilot/npm-loader.js",
            "node node_modules/@other/copilot/task.js",
            "node /opt/node_modules/@github/copilot/test.js",
            "node /opt/node_modules/@other/copilot/bin/copilot",
        ] {
            assert_eq!(agent_in(command), None, "{command}");
            assert!(is_agent_command(command), "{command}");
        }
        for command in [
            "copilot",
            "/opt/homebrew/bin/copilot",
            "node /opt/bin/copilot",
            "node node_modules/.bin/copilot",
            "node node_modules/@github/copilot/npm-loader.js",
            "node --require ./hook.js /opt/node_modules/@github/copilot/npm-loader.js",
        ] {
            assert_eq!(agent_in(command), Some("copilot"), "{command}");
            assert!(is_agent_command(command), "{command}");
        }
    }

    #[test]
    fn leaves_everything_else_unnamed() {
        for command in [
            "",
            "-zsh",
            "/bin/zsh -l",
            "vim claude",
            "node server.js",
            "node claude.config.js",
            "node -e claude",
            "bash -c claude",
            "/Users/sam/codex/target/debug/app",
            "git commit -m codex",
            "grep -r claude .",
            "tail -f /var/log/claude/versions/2.1.log",
            "python3 -m http.server",
            "3proxy",
        ] {
            assert_eq!(agent_in(command), None, "{command}");
        }
    }

    #[test]
    fn tells_a_waiting_shell_from_a_busy_one() {
        for command in ["-zsh", "/bin/zsh -l", "-zsh -g", "bash --login", "fish"] {
            assert!(is_prompt(command), "{command}");
        }
        for command in ["bash build.sh", "zsh -c make", "vim", "", "ssh host"] {
            assert!(!is_prompt(command), "{command}");
        }
    }

    fn named(id: &str) -> String {
        crate::native_sessions::session_name(id).unwrap()
    }

    fn record(session: &str, active: &str, mode: &str, tty: &str, path: &str) -> String {
        titled(session, active, mode, tty, "1", "studio.local", path)
    }

    fn titled(
        session: &str,
        active: &str,
        mode: &str,
        tty: &str,
        host: &str,
        title: &str,
        path: &str,
    ) -> String {
        format!(
            "{session} {active} {mode} {tty} {host} {} {title} {} {path}\n",
            title.len(),
            path.len()
        )
    }

    fn titles(output: &str, processes: &str) -> Vec<Option<String>> {
        let mut seen = SeenTitles::default();
        let processes = parse_processes(processes);
        let mut poll = |titled: bool| {
            let mut terminals = parse_terminals(output.as_bytes());
            for terminal in &mut terminals {
                terminal.title = terminal.title.take().filter(|_| titled);
            }
            describe(terminals, &processes, &processes, &mut seen)
        };
        poll(false);
        poll(true)
            .into_iter()
            .map(|session| session.title)
            .collect()
    }

    #[test]
    fn passes_on_the_title_an_agent_sets_and_no_other() {
        let title = |id: &str, tty: &str, host: &str, title: &str| {
            titled(&named(id), "11", "0", tty, host, title, "/work")
        };
        let output = [
            title("a", "/dev/ttys001", "0", "✳ Fix login"),
            // A shell's title can be the command it runs.
            title("b", "/dev/ttys002", "0", "TOKEN=hunter2 make"),
            title("c", "/dev/ttys003", "1", "studio.local"),
            title("d", "/dev/ttys004", "0", ""),
        ]
        .concat();
        let processes = "10 10 10 ttys001 claude\n20 20 20 ttys002 make\n\
                         30 30 30 ttys003 codex\n40 40 40 ttys004 codex\n";
        assert_eq!(
            titles(&output, processes),
            [Some("✳ Fix login".to_string()), None, None, None]
        );
    }

    #[test]
    fn the_command_that_started_an_agent_is_not_its_title() {
        for title in [
            "claude 'use hunter2'",
            "TOKEN=hunter2 claude",
            "/opt/homebrew/bin/codex --key hunter2",
            "node /opt/lib/node_modules/openclaw/dist/index.js",
        ] {
            assert!(is_agent_command(title), "{title}");
        }
        for title in ["✳ Fix login", "Claude Code", "Teach claude to rename", ""] {
            assert!(!is_agent_command(title), "{title}");
        }
    }

    /// What each poll passes on, from (agent process, title) pairs.
    fn passed_on(polls: &[(Option<i32>, &str)]) -> Vec<Option<String>> {
        let mut seen = SeenTitles::default();
        polls
            .iter()
            .map(|(agent, title)| {
                let title = Some(title.to_string());
                own_title(&mut seen, "a", *agent, title)
            })
            .collect()
    }

    #[test]
    fn foreground_token_changes_on_replacement_and_lost_observation() {
        let mut seen = SeenTitles::default();
        let terminal = record(&named("a"), "11", "0", "/dev/ttys001", "/work");
        let first = parse_processes("10 10 10 ttys001 copilot --example private-argument");
        let replacement = parse_processes("11 11 11 ttys001 copilot");
        let changed = parse_processes("11 11 11 ttys001 codex");
        let shell = parse_processes("5 5 5 ttys001 -zsh");
        let mut token = |before: &[Process], after: &[Process]| {
            describe(
                parse_terminals(terminal.as_bytes()),
                before,
                after,
                &mut seen,
            )
            .remove(0)
            .foreground_token
        };
        let initial = token(&first, &first).unwrap();
        assert_eq!(token(&first, &first).as_ref(), Some(&initial));
        assert_ne!(initial, "10");
        assert!(!initial.contains("private-argument"));
        let next = token(&replacement, &replacement).unwrap();
        assert_ne!(initial, next);
        let switched = token(&changed, &changed).unwrap();
        assert_ne!(next, switched);
        assert_eq!(token(&changed, &[]), None);
        let resumed = token(&changed, &changed).unwrap();
        assert_ne!(switched, resumed);
        assert_eq!(token(&changed, &shell), None);
        assert_eq!(token(&shell, &shell), None);
        assert_ne!(resumed, token(&changed, &changed).unwrap());
    }

    fn check_title_gap(missing_terminal: bool) {
        let mut seen = SeenTitles::default();
        let agent = parse_processes("10 10 10 ttys001 copilot");
        let terminal = |title| {
            let row = titled(&named("a"), "11", "0", "/dev/ttys001", "0", title, "/work");
            parse_terminals(row.as_bytes())
        };
        let first = describe(terminal("shell command"), &agent, &agent, &mut seen);
        let gap = if missing_terminal {
            let other = record(&named("b"), "11", "0", "/dev/ttys002", "/work");
            describe(parse_terminals(other.as_bytes()), &[], &[], &mut seen)
        } else {
            describe(terminal("topic"), &[], &agent, &mut seen)
        };
        assert_eq!(gap[0].foreground_token, None);
        assert_eq!(gap[0].title, None);
        let resumed = describe(terminal("topic"), &agent, &agent, &mut seen);
        assert_ne!(first[0].foreground_token, resumed[0].foreground_token);
        let restored = describe(terminal("shell command"), &agent, &agent, &mut seen);
        assert_eq!(restored[0].title, None);
    }

    #[test]
    fn a_missing_first_process_sample_does_not_expose_a_shell_title() {
        check_title_gap(false);
    }

    #[test]
    fn a_partial_terminal_listing_does_not_expose_a_shell_title() {
        check_title_gap(true);
    }

    #[test]
    fn absent_title_history_is_bounded() {
        let mut seen = SeenTitles::default();
        for n in 0..=SeenTitles::MAX_ABSENT {
            own_title(&mut seen, &n.to_string(), Some(10), None);
            seen.begin_poll(&[]);
        }
        assert_eq!(seen.entries.len(), SeenTitles::MAX_ABSENT);
        assert!(!seen.entries.contains_key("0"));
    }

    #[test]
    fn empty_terminal_sample_retires_the_token_without_forgetting_the_shell_title() {
        let mut seen = SeenTitles::default();
        let agent = parse_processes("10 10 10 ttys001 copilot");
        let terminal = |title| {
            let row = titled(&named("a"), "11", "0", "/dev/ttys001", "0", title, "/work");
            parse_terminals(row.as_bytes())
        };
        let first = describe(terminal("shell command"), &agent, &agent, &mut seen);
        assert!(first[0].foreground_token.is_some());
        assert!(describe(vec![], &[], &[], &mut seen).is_empty());
        let resumed = describe(terminal("topic"), &agent, &agent, &mut seen);
        assert!(resumed[0].foreground_token.is_some());
        assert_ne!(first[0].foreground_token, resumed[0].foreground_token);
        let restored = describe(terminal("shell command"), &agent, &agent, &mut seen);
        assert_eq!(restored[0].title, None);
    }

    #[test]
    fn shell_input_requires_a_stable_foreground_shell() {
        let terminal = record(&named("a"), "11", "0", "/dev/ttys001", "/work");
        let before = parse_processes("5 5 5 ttys001 -zsh");
        for (after, expected) in [
            ("10 10 10 ttys001 copilot", false),
            ("11 11 11 ttys001 -zsh", false),
            ("5 5 5 ttys001 zsh -c task", false),
            ("5 5 5 ttys001 -zsh\n6 5 5 ttys001 task", false),
            ("", false),
            ("5 5 5 ttys001 -zsh", true),
        ] {
            let result = describe(
                parse_terminals(terminal.as_bytes()),
                &before,
                &parse_processes(after),
                &mut SeenTitles::default(),
            );
            assert_eq!(result[0].at_prompt, expected, "{after}");
            assert!(result[0].agent.is_none());
        }
    }

    #[test]
    fn an_agent_badge_requires_the_same_foreground_process_across_the_poll() {
        let terminal = record(&named("a"), "11", "0", "/dev/ttys001", "/work");
        let before = parse_processes("10 10 10 ttys001 copilot");
        for (after, expected) in [
            ("5 5 5 ttys001 -zsh", None),
            ("11 11 11 ttys001 copilot", None),
            ("10 10 10 ttys001 codex", None),
            ("", None),
            ("10 10 10 ttys001 copilot", Some("copilot")),
        ] {
            let result = describe(
                parse_terminals(terminal.as_bytes()),
                &before,
                &parse_processes(after),
                &mut SeenTitles::default(),
            );
            assert_eq!(result[0].agent, expected, "{after}");
            assert!(!result[0].at_prompt);
        }
    }

    #[test]
    fn an_incomplete_second_sample_cannot_expose_the_original_shell_title() {
        let agent = parse_processes("10 10 10 ttys001 copilot");
        let mut seen = SeenTitles::default();
        let mut poll = |title: &str, after: &[Process]| {
            let terminal = titled(&named("a"), "11", "0", "/dev/ttys001", "0", title, "/work");
            describe(
                parse_terminals(terminal.as_bytes()),
                &agent,
                after,
                &mut seen,
            )
            .remove(0)
            .title
        };
        assert_eq!(poll("shell command", &agent), None);
        assert_eq!(poll("topic", &[]), None);
        let resumed = poll("topic", &agent);
        assert_eq!(poll("shell command", &agent), None);
        assert_eq!(resumed.as_deref(), Some("topic"));
    }

    #[test]
    fn a_title_read_while_the_agent_quits_is_not_passed_on() {
        let process = |pid, command: &str| Process {
            pid,
            group: pid,
            foreground: pid,
            tty: "ttys001".into(),
            command: command.into(),
        };
        let poll = |after: Process| {
            let terminal = |title: &str| Terminal {
                id: "a".into(),
                tty: "ttys001".into(),
                cwd: "/repo".into(),
                browsing: false,
                title: Some(title.into()),
            };
            let agent = [process(10, "claude")];
            let mut seen = SeenTitles::default();
            describe(vec![terminal("~")], &agent, &agent, &mut seen);
            describe(vec![terminal("my shell")], &agent, &[after], &mut seen)
                .remove(0)
                .title
        };
        assert_eq!(poll(process(5, "-zsh")), None);
        assert_eq!(poll(process(20, "claude")), None);
        assert_eq!(poll(process(10, "claude")).as_deref(), Some("my shell"));
    }

    #[test]
    fn a_title_that_was_there_before_the_agent_is_never_passed_on() {
        let command = "cd app && c my password is hunter2";
        let topic = Some("✳ Fix login".to_string());
        assert_eq!(
            passed_on(&[
                (None, "~/app"),
                (Some(10), command),
                (Some(10), command),
                (Some(10), "✳ Fix login"),
                // Put back as the agent quits.
                (Some(10), command),
                (Some(10), "✳ Fix login"),
                // The next agent starts under a title of its own.
                (Some(20), "c more hunter2"),
                (None, command),
                (Some(20), command),
            ]),
            [
                None,
                None,
                None,
                topic.clone(),
                None,
                topic,
                None,
                None,
                None
            ]
        );
    }

    #[test]
    fn a_title_is_short_plain_and_cannot_add_a_session() {
        let forged = format!("a\n{} 11 0 /dev/ttys044 0 1 x 2 /x\n", named("b"));
        let output = [
            titled(&named("a"), "11", "0", "/dev/ttys001", "0", &forged, "/w"),
            titled(
                &named("c"),
                "11",
                "0",
                "/dev/ttys003",
                "0",
                &"é".repeat(5000),
                "/w",
            ),
        ]
        .concat();
        let found = titles(&output, "10 10 10 ttys001 claude\n30 30 30 ttys003 codex\n");
        assert_eq!(found.len(), 2);
        let first = found[0].as_deref().unwrap();
        assert!(!first.contains(char::is_control), "{first:?}");
        assert_eq!(
            found[1].as_deref().map(|title| title.chars().count()),
            Some(256)
        );
    }

    #[test]
    fn describes_each_session_by_what_is_in_front() {
        let output = [
            record(&named("a"), "11", "0", "/dev/ttys001", "/Users/sam/My Café"),
            record(&named("b"), "11", "0", "/dev/ttys002", "/work"),
            record(&named("c"), "11", "0", "/dev/ttys003", "/work"),
            record(&named("d"), "11", "0", "/dev/ttys004", ""),
            record(&named("e"), "01", "0", "/dev/ttys005", "/hidden"),
            record("other", "11", "0", "/dev/ttys006", "/work"),
            record(&named("f"), "11", "0", "/dev/ttys1;ls", "/work"),
            record(&named("g"), "11", "1", "/dev/ttys007", "/work"),
        ]
        .concat();
        let terminals = parse_terminals(output.as_bytes());
        let processes = parse_processes(
            "  35173 35173 35173 ttys001  /bin/zsh -l\n\
             90 90 120 ttys002 -zsh\n\
             121 120 120 ttys002 codex mcp-server\n\
             120 120 120 ttys002 claude --token hunter2\n\
             200 200 210 ttys003 -zsh\n\
             211 210 210 ttys003 coven tui\n\
             210 210 210 ttys003 /bin/bash /tmp/Browser.command\n\
             202 202 210 ttys003 codex\n\
             300 300 300 ttys007 -zsh\n\
             junk\n",
        );
        let sessions = describe(
            terminals,
            &processes,
            &processes,
            &mut SeenTitles::default(),
        );
        let summary = sessions
            .iter()
            .map(|s| (s.id.as_str(), s.agent, s.at_prompt, s.cwd.as_deref()))
            .collect::<Vec<_>>();
        assert_eq!(
            summary,
            [
                ("a", None, true, Some("/Users/sam/My Café")),
                ("b", Some("claude"), false, Some("/work")),
                ("c", Some("coven"), false, Some("/work")),
                ("d", None, false, None),
                ("g", None, false, Some("/work")),
            ]
        );
        let sent = serde_json::to_string(&sessions).unwrap();
        assert!(!sent.contains("hunter2"));
        assert!(!sent.contains("pid"));
        assert!(!sent.contains("command"));
        assert!(sent.contains(r#""foregroundToken":null"#));
        assert!(sent.contains(r#""foregroundToken":"fg-"#));
        assert!(sent.contains(r#""atPrompt":true"#));
    }

    #[test]
    fn a_folder_name_cannot_add_a_session_or_cut_a_path_short() {
        let forged = format!("/work/a\n{} 11 0 /dev/ttys044 /x", named("b"));
        let output = [
            record(&named("a"), "11", "0", "/dev/ttys001", &forged),
            record(&named("c"), "11", "0", "/dev/ttys003", "/work/a b"),
        ]
        .concat();
        let terminals = parse_terminals(output.as_bytes());
        let found = terminals
            .iter()
            .map(|terminal| (terminal.id.as_str(), terminal.cwd.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(found, [("a", forged.as_str()), ("c", "/work/a b")]);
    }

    #[test]
    fn nothing_after_a_record_that_does_not_parse_is_trusted() {
        let good = record(&named("a"), "11", "0", "/dev/ttys001", "/work");
        for broken in [
            // A length that does not match the path, or the title.
            format!("{} 11 0 /dev/ttys002 0 1 x 9 /work\n", named("b")),
            format!("{} 11 0 /dev/ttys002 0 9 x 5 /work\n", named("b")),
            // No length, as from a tmux that does not know the modifier.
            format!("{} 11 0 /dev/ttys002 0  x  /work\n", named("b")),
            format!("{} 11 0\n", named("b")),
        ] {
            let output = [good.clone(), broken, good.replace("ttys001", "ttys003")].concat();
            let terminals = parse_terminals(output.as_bytes());
            assert_eq!(terminals.len(), 1, "{output:?}");
            assert_eq!(terminals[0].tty, "ttys001");
        }
    }

    #[test]
    fn a_closed_terminal_hides_no_other_terminal() {
        let terminals = [
            Terminal {
                id: "a".into(),
                tty: "ttys001".into(),
                cwd: "/".into(),
                title: None,
                browsing: false,
            },
            Terminal {
                id: "gone".into(),
                tty: "ttys99999".into(),
                cwd: "/".into(),
                title: None,
                browsing: false,
            },
        ];
        let processes = processes_on(
            "  10 10 10 ttys001 -zsh\n  20 20 20 ttys002 vim\n  30 30 30 ?? launchd\n",
            &terminals,
        );
        assert_eq!(
            processes
                .iter()
                .map(|process| process.pid)
                .collect::<Vec<_>>(),
            [10]
        );
    }

    #[test]
    fn asks_only_the_apps_own_tmux_server() {
        let args = build_terminals_args(Path::new("/tmp/psyche-native.sock"));
        assert_eq!(
            &args[0..4],
            ["-S", "/tmp/psyche-native.sock", "-u", "list-panes"]
        );
    }

    #[cfg(unix)]
    fn shell(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_hangs_is_ended_at_the_deadline() {
        let folder = tempfile::tempdir().unwrap();
        let pid = folder.path().join("pid");
        for (index, script) in [
            format!("echo $$ > '{}'; exec sleep 30", pid.display()),
            // It has answered, but does not end.
            format!("echo $$ > '{}'; exec sleep 30 >&-", pid.display()),
        ]
        .iter()
        .enumerate()
        {
            let started = Instant::now();
            let deadline = started + Duration::from_secs(3);
            let error = output_before(shell(script), "tmux", deadline).unwrap_err();
            assert_eq!(error, "tmux took too long");
            assert!(started.elapsed() < Duration::from_secs(20), "{index}");
            let pid: i32 = std::fs::read_to_string(&pid)
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            assert!((0..100).any(|_| {
                std::thread::sleep(Duration::from_millis(20));
                unsafe { libc::kill(pid, 0) == -1 }
            }));
            // Once it has ended, lookups go on.
            assert!((0..100).any(|_| {
                std::thread::sleep(Duration::from_millis(20));
                ENDING.load(Ordering::SeqCst) == 0
            }));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_long_answer_and_a_failed_one_both_come_back_whole() {
        let soon = || Instant::now() + Duration::from_secs(20);
        // More than a pipe holds.
        let long = output_before(shell("yes ab | head -c 300000"), "ps", soon()).unwrap();
        assert!(long.status.success());
        assert_eq!(long.stdout.len(), 300_000);
        let failed = output_before(shell("echo some; exit 3"), "ps", soon()).unwrap();
        assert_eq!(failed.status.code(), Some(3));
        assert_eq!(failed.stdout, b"some\n");
        let missing = Command::new("/nonexistent/ps");
        assert!(output_before(missing, "ps", soon()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_terminal_that_is_gone_has_no_processes() {
        let gone = [Terminal {
            id: "a".into(),
            tty: "ttys99999".into(),
            cwd: "/".into(),
            title: None,
            browsing: false,
        }];
        assert_eq!(
            processes_on(
                &list_processes(Instant::now() + LOOKUP_LIMIT).unwrap(),
                &gone
            ),
            Vec::new()
        );
    }
}
