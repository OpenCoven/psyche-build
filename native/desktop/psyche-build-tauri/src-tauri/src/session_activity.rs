//! What each native session is running: an agent CLI the app knows, a shell at
//! its prompt, or something else. tmux names the terminals and `ps` lists what
//! runs in them. Command lines can carry secrets, so they are read here and go no
//! further: the page gets a name from a fixed list.

use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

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

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSessionActivity {
    pub(crate) id: String,
    pub(crate) agent: Option<&'static str>,
    /// The shell itself is in front, waiting for a command.
    pub(crate) at_prompt: bool,
    pub(crate) cwd: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct Terminal {
    id: String,
    tty: String,
    cwd: String,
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
        "#{session_name} #{window_active}#{pane_active} #{pane_in_mode} #{pane_tty} #{pane_current_path}"
            .into(),
    ]
}

fn parse_terminals(output: &str) -> Vec<Terminal> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(5, ' ');
            let id = crate::native_sessions::session_id_from_name(fields.next()?)?;
            if fields.next()? != "11" {
                return None;
            }
            let browsing = fields.next()? != "0";
            let tty = fields.next()?.strip_prefix("/dev/")?.to_string();
            let name = tty
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'/');
            (name && !tty.is_empty()).then(|| Terminal {
                id,
                tty,
                cwd: fields.next().unwrap_or_default().to_string(),
                browsing,
            })
        })
        .collect()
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

fn agent_in(command: &str) -> Option<&'static str> {
    let mut words = command.split_whitespace();
    let program = words.next()?;
    let name = program_name(program);
    if let Some(agent) = known_agent(&name) {
        return Some(agent);
    }
    // Claude's installer keeps each release in a file named by its version.
    if name.starts_with(|first: char| first.is_ascii_digit()) {
        let owner = program.rsplit_once("/versions/")?.0;
        return known_agent(&program_name(owner));
    }
    if !is_interpreter(&name) {
        return None;
    }
    // The first word that isn't an option is the script.
    let script = loop {
        let word = words.next()?;
        if word == "-c" || word == "-e" {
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
    known_agent(&program_name(script)).or_else(|| known_agent(&package_name(script)?))
}

/// A shell with a script or `-c` to run is busy; with options alone it's waiting.
fn is_prompt(command: &str) -> bool {
    let mut words = command.split_whitespace();
    words
        .next()
        .is_some_and(|program| SHELLS.contains(&program_name(program).as_str()))
        && words.all(|word| word.starts_with('-') && word != "-c")
}

fn describe(terminals: Vec<Terminal>, processes: &[Process]) -> Vec<NativeSessionActivity> {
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
    terminals
        .into_iter()
        .map(|terminal| {
            let group = foreground
                .get(terminal.tty.as_str())
                .map(Vec::as_slice)
                .unwrap_or_default();
            let agent = group.iter().find_map(|process| agent_in(&process.command));
            NativeSessionActivity {
                id: terminal.id,
                agent,
                at_prompt: agent.is_none()
                    && !terminal.browsing
                    && group.len() == 1
                    && is_prompt(group[0].command.as_str()),
                cwd: Path::new(&terminal.cwd)
                    .is_absolute()
                    .then_some(terminal.cwd),
            }
        })
        .collect()
}

#[cfg(unix)]
fn processes_in(terminals: &[Terminal]) -> Result<Vec<Process>, String> {
    let ttys = terminals
        .iter()
        .map(|terminal| terminal.tty.as_str())
        .collect::<Vec<_>>()
        .join(",");
    let output = Command::new("/bin/ps")
        .args(["-ww", "-o", "pid=,pgid=,tpgid=,tty=,command=", "-t", &ttys])
        .output()
        .map_err(|error| format!("failed to list session processes: {error}"))?;
    Ok(parse_processes(&String::from_utf8_lossy(&output.stdout)))
}

#[cfg(not(unix))]
fn processes_in(_terminals: &[Terminal]) -> Result<Vec<Process>, String> {
    Ok(Vec::new())
}

fn read_session_activity() -> Result<Vec<NativeSessionActivity>, String> {
    let socket = crate::native_sessions::native_socket_path()?;
    let output = crate::native_sessions::tmux_output(build_terminals_args(&socket))?;
    // No server means no sessions, which is an answer too.
    let terminals = if output.status.success() {
        parse_terminals(&String::from_utf8_lossy(&output.stdout))
    } else {
        Vec::new()
    };
    if terminals.is_empty() {
        return Ok(Vec::new());
    }
    let processes = processes_in(&terminals)?;
    Ok(describe(terminals, &processes))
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

    #[test]
    fn describes_each_session_by_what_is_in_front() {
        let terminals = parse_terminals(&format!(
            "{} 11 0 /dev/ttys001 /Users/sam/My Café\n{} 11 0 /dev/ttys002 /work\n{} 11 0 /dev/ttys003 /work\n\
             {} 11 0 /dev/ttys004 \n{} 01 0 /dev/ttys005 /hidden\nother 11 0 /dev/ttys006 /work\n\
             {} 11 0 /dev/ttys1;ls /work\n{} 11 1 /dev/ttys007 /work\n",
            named("a"), named("b"), named("c"), named("d"), named("e"), named("f"), named("g"),
        ));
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
        let sessions = describe(terminals, &processes);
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
        assert!(sent.contains(r#""atPrompt":true"#));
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
    #[test]
    fn a_terminal_that_is_gone_has_no_processes() {
        let gone = [Terminal {
            id: "a".into(),
            tty: "ttys99999".into(),
            cwd: "/".into(),
            browsing: false,
        }];
        assert_eq!(processes_in(&gone), Ok(Vec::new()));
    }
}
