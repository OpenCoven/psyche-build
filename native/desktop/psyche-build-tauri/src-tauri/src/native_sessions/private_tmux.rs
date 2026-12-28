//! Run with cargo test --locked private_tmux -- --ignored
//! The standalone desktop CI job does not provision tmux.
use super::*;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::time::{Duration, Instant};

struct Server(tempfile::TempDir);

impl Server {
    fn socket(&self) -> PathBuf {
        self.0.path().join("s")
    }

    fn run(&self, args: Vec<String>) -> Output {
        assert_eq!(args[0], "-S");
        assert_eq!(Path::new(&args[1]), self.socket());
        Command::new(crate::which_on_path("tmux").unwrap())
            .env_clear()
            .env("HOME", self.0.path())
            .env("SHELL", "/bin/sh")
            .env("PATH", "/usr/bin:/bin")
            .current_dir(self.0.path())
            .args(["-f", "/dev/null"])
            .args(args)
            .output()
            .unwrap()
    }

    fn probe(&self, args: &[&str]) -> Output {
        let mut argv = vec!["-S".to_string(), self.socket().display().to_string()];
        argv.extend(args.iter().map(|s| s.to_string()));
        self.run(argv)
    }

    fn create(&self, id: &str, project: &str) {
        let cwd = self.0.path().join(project);
        std::fs::create_dir_all(&cwd).unwrap();
        let request = NativeSessionCreate {
            id: id.into(),
            project_root: cwd.display().to_string(),
            cwd: cwd.display().to_string(),
            launch_kind: NativeLaunchKind::Shell,
            coven_session_id: None,
        };
        let args = build_create_args(
            &self.socket(),
            &request,
            "/bin/sh",
            &["-c".into(), format!("printf MARK_{project}; sleep 40")],
        )
        .unwrap();
        assert!(self.run(args).status.success());
        until(|| self.capture(id, project));
    }

    fn capture(&self, id: &str, project: &str) -> bool {
        let out = self.run(build_capture_args(&self.socket(), id).unwrap());
        out.status.success()
            && String::from_utf8_lossy(&out.stdout).contains(&format!("MARK_{project}"))
    }

    fn attach(&self, id: &str, expected: bool, stop: bool) {
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let args = build_attach_args(&self.socket(), id).unwrap();
        assert_eq!(args[0], "-S");
        assert_eq!(Path::new(&args[1]), self.socket());
        let mut cmd = CommandBuilder::new(crate::which_on_path("tmux").unwrap());
        cmd.env_clear();
        cmd.env("HOME", self.0.path());
        cmd.env("SHELL", "/bin/sh");
        cmd.env("PATH", "/usr/bin:/bin");
        cmd.env("TERM", "xterm-256color");
        cmd.cwd(self.0.path());
        cmd.args(args);
        let mut client = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        // Drain terminal negotiation and redraw output as a real client would.
        let mut reader = pair.master.try_clone_reader().unwrap();
        let _drain = std::thread::spawn(move || {
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
        });
        if expected {
            let name = session_name(id).unwrap();
            until(|| {
                assert!(
                    client.try_wait().unwrap().is_none(),
                    "client exited before attach"
                );
                self.probe(&["list-clients", "-F", "#{session_name}"])
                    .stdout
                    == format!("{name}\n").as_bytes()
            });
            if stop {
                stop_native_session_at(&self.socket(), id).unwrap();
            } else {
                assert!(self
                    .probe(&["detach-client", "-s", &format!("={name}")])
                    .status
                    .success());
            }
        }
        until(|| client.try_wait().unwrap().is_some());
        if !expected {
            assert!(!client.wait().unwrap().success());
        }
    }
}

#[track_caller]
fn until(mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(start.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(20));
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if let Some(tmux) = crate::which_on_path("tmux") {
            let _ = Command::new(tmux)
                .env_clear()
                .args(["-f", "/dev/null", "-S"])
                .arg(self.socket())
                .arg("kill-server")
                .output();
        }
    }
}

#[test]
#[ignore = "requires tmux and a PTY"]
fn stale_targets_never_reach_another_project() {
    let server = Server(tempfile::tempdir_in("/tmp").unwrap());
    let socket = server.socket();
    server.create("t-10", "B");
    server.create("other", "C");
    server.create("t-1", "A");
    server.attach("t-1", true, false);
    assert!(server.capture("t-1", "A"));
    assert!(list_native_sessions_at(&socket)
        .unwrap()
        .contains(&"t-1".to_owned()));
    server.attach("t-1", true, true);

    // Retry and Stop can both have discovered the vanished session.
    for multiple in [false, true] {
        if multiple {
            server.create("t-11", "D");
        }
        let capture = server.run(build_capture_args(&socket, "t-1").unwrap());
        assert!(!capture.status.success() && capture.stdout.is_empty());
        server.attach("t-1", false, false);
        stop_native_session_at(&socket, "t-1").unwrap();
        assert!(server.capture("t-10", "B"));
        assert!(server.capture("other", "C"));
        if multiple {
            assert!(server.capture("t-11", "D"));
        }
    }
}

#[test]
#[ignore = "requires tmux"]
fn uncertain_discovery_never_authorizes_replacement() {
    let tree = tempfile::tempdir_in("/tmp").unwrap();
    for filename in [
        "failed to connect",
        "no server running",
        "can't find session",
    ] {
        let file = tree.path().join(filename);
        std::fs::write(&file, b"").unwrap();
        assert!(list_native_sessions_at(&file).is_err());
        assert!(stop_native_session_at(&file, "t-1").is_err());
    }
}

#[test]
#[ignore = "requires tmux"]
fn malformed_owned_name_invalidates_discovery() {
    let server = Server(tempfile::tempdir_in("/tmp").unwrap());
    assert!(server
        .probe(&["new-session", "-ds", "fixture", "sleep 40"])
        .status
        .success());
    assert_eq!(list_native_sessions_at(&server.socket()), Ok(vec![]));
    assert!(server
        .probe(&["new-session", "-ds", "psyche-invalid", "sleep 40"])
        .status
        .success());
    assert!(list_native_sessions_at(&server.socket()).is_err());
}

#[test]
#[ignore = "requires tmux"]
fn distinguish_stale_from_temporarily_unavailable() {
    use std::os::unix::net::UnixListener;
    let tree = tempfile::tempdir_in("/tmp").unwrap();
    let socket = tree.path().join("stale");
    drop(UnixListener::bind(&socket).unwrap());
    assert_eq!(list_native_sessions_at(&socket), Ok(vec![]));
    assert_eq!(stop_native_session_at(&socket, "t-1"), Ok(()));

    let server = Server(tempfile::tempdir_in("/tmp").unwrap());
    server.create("t-1", "A");
    let file = server.socket();
    let saved = file.with_extension("saved");
    std::fs::rename(&file, &saved).unwrap();
    std::fs::write(&file, b"").unwrap();
    let result = list_native_sessions_at(&file);
    std::fs::rename(&saved, &file).unwrap();
    assert!(result.is_err());
    assert_eq!(list_native_sessions_at(&file), Ok(vec!["t-1".to_string()]));
    assert!(server.capture("t-1", "A"));
}
