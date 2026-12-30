use std::future::Future;
use std::io::Cursor;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

#[cfg(not(windows))]
struct TestLivePtySession {
    token: PtySessionToken,
    pump: OutputPump,
}

#[cfg(not(windows))]
impl TestLivePtySession {
    fn register(thread_id: &str) -> Self {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 10,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let writer = pair.master.take_writer().unwrap();
        let (_, reader_cancellation) = prepare_pty_reader(pair.master.as_ref()).unwrap();
        let pending = PendingPtyStart::reserve(thread_id).unwrap();
        let pump = OutputPump::new_with_generation(thread_id.to_string(), pending.token.generation)
            .unwrap();
        let (token, install_outcome) = pending
            .install(PtySession {
                attachment_workspace: None,
                master: Arc::new(Mutex::new(pair.master)),
                writer: Arc::new(Mutex::new(writer)),
                operation_lane: Arc::new(tokio::sync::Mutex::new(())),
                operation_admission: Arc::new(tokio::sync::Semaphore::new(2)),
                pump: pump.clone(),
                terminator: crate::pty_process::tests::recording_terminator(Arc::new(
                    AtomicUsize::new(0),
                )),
                reader_cancellation,
                pid: Some(42),
                spawn_time_unix_secs: 99,
            })
            .unwrap();
        assert!(matches!(install_outcome, InstallSessionOutcome::Running));
        Self { token, pump }
    }
}

#[cfg(not(windows))]
impl Drop for TestLivePtySession {
    fn drop(&mut self) {
        let action = {
            let mut registry = PTY_LIFECYCLES.lock();
            registry.stop(&self.token.thread_id, Some(self.token.generation))
        };
        if let Ok(StopSessionOutcome::Terminate { session, .. }) = action {
            drop(session);
        }
        PTY_LIFECYCLES.lock().finish_exit(&self.token);
    }
}

use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pty_operation_lane_prevents_a_later_operation_from_overtaking() {
    let lane = Arc::new(tokio::sync::Mutex::new(()));
    let initial_guard = Arc::clone(&lane).lock_owned().await;
    let order = Arc::new(Mutex::new(Vec::new()));

    let (first_waiting_tx, first_waiting_rx) = tokio::sync::oneshot::channel();
    let first_lane = Arc::clone(&lane);
    let first_order = Arc::clone(&order);
    let first = tokio::spawn(async move {
        let mut first_waiting_tx = Some(first_waiting_tx);
        let lock = first_lane.lock_owned();
        tokio::pin!(lock);
        let _guard = std::future::poll_fn(|context| {
            let result = lock.as_mut().poll(context);
            if result.is_pending() {
                if let Some(waiting_tx) = first_waiting_tx.take() {
                    let _ = waiting_tx.send(());
                }
            }
            result
        })
        .await;
        first_order.lock().push(1);
    });
    first_waiting_rx.await.unwrap();

    let (second_waiting_tx, second_waiting_rx) = tokio::sync::oneshot::channel();
    let second_lane = Arc::clone(&lane);
    let second_order = Arc::clone(&order);
    let second = tokio::spawn(async move {
        let mut second_waiting_tx = Some(second_waiting_tx);
        let lock = second_lane.lock_owned();
        tokio::pin!(lock);
        let _guard = std::future::poll_fn(|context| {
            let result = lock.as_mut().poll(context);
            if result.is_pending() {
                if let Some(waiting_tx) = second_waiting_tx.take() {
                    let _ = waiting_tx.send(());
                }
            }
            result
        })
        .await;
        second_order.lock().push(2);
    });
    second_waiting_rx.await.unwrap();

    drop(initial_guard);
    first.await.unwrap();
    second.await.unwrap();
    assert_eq!(*order.lock(), vec![1, 2]);
}

#[test]
fn pty_operation_admission_is_bounded() {
    let admission = Arc::new(tokio::sync::Semaphore::new(2));
    let first = Arc::clone(&admission).try_acquire_owned().unwrap();
    let second = Arc::clone(&admission).try_acquire_owned().unwrap();
    assert!(Arc::clone(&admission).try_acquire_owned().is_err());
    drop(first);
    assert!(Arc::clone(&admission).try_acquire_owned().is_ok());
    drop(second);
}

#[test]
fn browser_privileged_commands_reject_external_callers() {
    assert_eq!(ensure_trusted_browser_caller("main"), Ok(()));
    assert!(ensure_trusted_browser_caller("psyche-browser-untrusted").is_err());
}

#[test]
fn pty_privileged_commands_reject_external_callers() {
    assert_eq!(ensure_trusted_pty_caller("main"), Ok(()));
    assert_eq!(
            ensure_trusted_pty_caller("psyche-browser-untrusted").unwrap_err(),
            "PTY authority is only available to trusted webview 'main'; rejected caller 'psyche-browser-untrusted'"
        );
}

#[test]
fn browser_snapshot_dimensions_are_bounded_before_capture() {
    assert!(validate_browser_snapshot_dimensions(800, 600).is_ok());
    assert!(validate_browser_snapshot_dimensions(0, 600).is_err());
    assert!(validate_browser_snapshot_dimensions(8192, 8192).is_err());
}

fn browser_navigation_waiter(url: &str) -> BrowserNavigationWaiter {
    let (completion, _receiver) = tokio::sync::oneshot::channel();
    BrowserNavigationWaiter {
        generation: 1,
        token: "requested-token".to_string(),
        requested_url: url.to_string(),
        native_view: None,
        navigation_identity: None,
        committed: false,
        completion: Some(completion),
    }
}

#[test]
fn browser_navigation_waiters_correlate_only_exact_native_identity() {
    let requested_label = "browser-native-identity-requested".to_string();
    let unrelated_label = "browser-native-identity-unrelated".to_string();
    let (requested_sender, mut requested_receiver) = tokio::sync::oneshot::channel();
    let (unrelated_sender, mut unrelated_receiver) = tokio::sync::oneshot::channel();
    BROWSER_NAVIGATION_WAITERS.lock().insert(
        requested_label.clone(),
        BrowserNavigationWaiter {
            generation: 41,
            token: "requested".to_string(),
            requested_url: "https://requested.example".to_string(),
            native_view: Some(410),
            navigation_identity: Some(41),
            committed: false,
            completion: Some(requested_sender),
        },
    );
    BROWSER_NAVIGATION_WAITERS.lock().insert(
        unrelated_label.clone(),
        BrowserNavigationWaiter {
            generation: 42,
            token: "unrelated".to_string(),
            requested_url: "https://unrelated.example".to_string(),
            native_view: Some(420),
            navigation_identity: Some(42),
            committed: false,
            completion: Some(unrelated_sender),
        },
    );

    assert!(!resolve_browser_navigation(
        &requested_label,
        41,
        "requested",
        410,
        99,
        Ok("https://user.example".to_string()),
    ));
    assert!(requested_receiver.try_recv().is_err());
    assert!(unrelated_receiver.try_recv().is_err());
    assert!(!resolve_browser_navigation(
        &requested_label,
        99,
        "requested",
        410,
        41,
        Ok("https://wrong-generation.example".to_string()),
    ));
    assert!(!resolve_browser_navigation(
        &requested_label,
        41,
        "wrong-token",
        410,
        41,
        Ok("https://wrong-token.example".to_string()),
    ));
    assert!(!resolve_browser_navigation(
        &requested_label,
        41,
        "requested",
        999,
        41,
        Ok("https://wrong-view.example".to_string()),
    ));
    assert!(resolve_browser_navigation(
        &requested_label,
        41,
        "requested",
        410,
        41,
        Ok("https://terminal.example".to_string()),
    ));
    let requested_result = requested_receiver.try_recv().unwrap().unwrap();
    assert_eq!(requested_result.terminal_url, "https://terminal.example");
    assert_eq!(
        browser_focus_identity(&requested_label),
        Some(BrowserFocusIdentity {
            generation: 41,
            navigation_token: "requested".to_string(),
            document_url: "https://terminal.example".to_string(),
        })
    );
    assert_eq!(browser_focus_identity(&unrelated_label), None);
    assert!(unrelated_receiver.try_recv().is_err());
    retire_browser_focus_label(&requested_label);
    BROWSER_NAVIGATION_WAITERS.lock().remove(&unrelated_label);
}

#[test]
fn a_redirect_after_the_requested_page_commits_completes_its_navigation() {
    let label = "browser-native-successor".to_string();
    let (sender, mut receiver) = tokio::sync::oneshot::channel();
    BROWSER_NAVIGATION_WAITERS.lock().insert(
        label.clone(),
        BrowserNavigationWaiter {
            generation: 81,
            token: "successor".to_string(),
            requested_url: "https://start.example".to_string(),
            native_view: Some(810),
            navigation_identity: Some(81),
            committed: false,
            completion: Some(sender),
        },
    );
    // The view's first blank page finishing tells nothing about the request.
    assert_eq!(browser_navigation_key_for_committed_successor(810, 7), None);
    assert!(!mark_browser_navigation_committed(810, 7));
    assert!(!mark_browser_navigation_committed(811, 81));
    assert!(mark_browser_navigation_committed(810, 81));
    assert_eq!(
        browser_navigation_key_for_committed_successor(811, 82),
        None
    );
    assert_eq!(
        browser_navigation_key_for_committed_successor(810, 81),
        None
    );
    let key = browser_navigation_key_for_committed_successor(810, 82).unwrap();
    assert_eq!(key.navigation_identity, 81);
    assert!(resolve_browser_navigation(
        &key.label,
        key.generation,
        &key.token,
        key.native_view,
        key.navigation_identity,
        Ok("https://landing.example/".to_string()),
    ));
    assert_eq!(
        receiver.try_recv().unwrap().unwrap().terminal_url,
        "https://landing.example/"
    );
    retire_browser_focus_label(&label);
}

#[test]
fn navigation_failures_settle_the_request_or_tell_the_page() {
    let waiter = |sender| BrowserNavigationWaiter {
        generation: 91,
        token: "failing".to_string(),
        requested_url: "https://unreachable.example".to_string(),
        native_view: Some(910),
        navigation_identity: Some(91),
        committed: false,
        completion: Some(sender),
    };
    let label = "browser-native-failing".to_string();

    // The requested page can't be reached: the request fails with the reason.
    let (sender, mut receiver) = tokio::sync::oneshot::channel();
    BROWSER_NAVIGATION_WAITERS
        .lock()
        .insert(label.clone(), waiter(sender));
    assert!(!settle_failed_browser_navigation(
        910,
        91,
        true,
        false,
        "No server",
        ""
    ));
    assert_eq!(receiver.try_recv().unwrap().unwrap_err(), "No server");
    assert_eq!(browser_focus_identity(&label), None);

    // It arrived, then another document replaced it before it finished.
    let (sender, mut receiver) = tokio::sync::oneshot::channel();
    BROWSER_NAVIGATION_WAITERS
        .lock()
        .insert(label.clone(), waiter(sender));
    assert!(mark_browser_navigation_committed(910, 91));
    assert!(!settle_failed_browser_navigation(
        910,
        91,
        false,
        true,
        "Cancelled",
        ""
    ));
    assert!(receiver.try_recv().is_err());
    // ...and that one could not be opened: the requested page stays.
    assert!(settle_failed_browser_navigation(
        910,
        92,
        true,
        false,
        "No server",
        "https://start.example/"
    ));
    assert_eq!(
        receiver.try_recv().unwrap().unwrap().terminal_url,
        "https://start.example/"
    );
    retire_browser_focus_label(&label);

    // No request: a link the page followed failed, and the page is told.
    assert!(settle_failed_browser_navigation(
        999,
        1,
        true,
        false,
        "No server",
        ""
    ));
    assert!(!settle_failed_browser_navigation(
        999,
        1,
        true,
        true,
        "Cancelled",
        ""
    ));
    assert!(!settle_failed_browser_navigation(
        999, 1, false, false, "Lost", ""
    ));
}

#[test]
fn browser_navigation_failure_does_not_publish_a_focus_identity() {
    let label = "browser-native-failure".to_string();
    let (sender, mut receiver) = tokio::sync::oneshot::channel();
    BROWSER_NAVIGATION_WAITERS.lock().insert(
        label.clone(),
        BrowserNavigationWaiter {
            generation: 51,
            token: "failure".to_string(),
            requested_url: "https://failure.example".to_string(),
            native_view: Some(510),
            navigation_identity: Some(52),
            committed: false,
            completion: Some(sender),
        },
    );

    assert!(resolve_browser_navigation(
        &label,
        51,
        "failure",
        510,
        52,
        Err("browser navigation failed".to_string()),
    ));
    assert_eq!(
        receiver.try_recv().unwrap().unwrap_err(),
        "browser navigation failed"
    );
    assert_eq!(browser_focus_identity(&label), None);
}

#[test]
fn browser_title_identity_tracks_pending_then_live_native_navigation() {
    let label = "browser-native-title".to_string();
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    BROWSER_NAVIGATION_WAITERS.lock().insert(
        label.clone(),
        BrowserNavigationWaiter {
            generation: 61,
            token: "pending-title".to_string(),
            requested_url: "https://pending-title.example".to_string(),
            native_view: Some(610),
            navigation_identity: Some(62),
            committed: false,
            completion: Some(sender),
        },
    );

    assert_eq!(
        browser_title_identity(&label),
        Some(BrowserFocusIdentity {
            generation: 61,
            navigation_token: "pending-title".to_string(),
            document_url: "https://pending-title.example".to_string(),
        })
    );
    BROWSER_NAVIGATION_WAITERS.lock().remove(&label);
    install_browser_focus_identity(
        label.clone(),
        BrowserFocusIdentity {
            generation: 63,
            navigation_token: "live-title".to_string(),
            document_url: "https://live-title.example".to_string(),
        },
    );
    assert_eq!(
        browser_title_identity(&label),
        Some(BrowserFocusIdentity {
            generation: 63,
            navigation_token: "live-title".to_string(),
            document_url: "https://live-title.example".to_string(),
        })
    );
    retire_browser_focus_label(&label);
}

#[test]
fn linux_navigation_state_completes_only_after_finished() {
    let requested = "https://example.test/path";
    let mut phase = BrowserLinuxNavigationPhase::AwaitingStart;

    assert_eq!(
        advance_browser_linux_navigation(
            &mut phase,
            BrowserLinuxNavigationEvent::Started,
            requested,
            requested,
        ),
        BrowserLinuxNavigationDecision::Pending
    );
    assert_eq!(
        advance_browser_linux_navigation(
            &mut phase,
            BrowserLinuxNavigationEvent::Committed,
            requested,
            requested,
        ),
        BrowserLinuxNavigationDecision::Pending
    );
    assert_eq!(
        advance_browser_linux_navigation(
            &mut phase,
            BrowserLinuxNavigationEvent::Finished,
            requested,
            requested,
        ),
        BrowserLinuxNavigationDecision::Complete(requested.to_string())
    );
}

#[test]
fn linux_navigation_state_accepts_owned_redirect_chains() {
    let requested = "http://example.test/login";
    let mut phase = BrowserLinuxNavigationPhase::AwaitingStart;

    for (event, url) in [
        (BrowserLinuxNavigationEvent::Started, requested),
        (
            BrowserLinuxNavigationEvent::Redirected,
            "https://example.test/login",
        ),
        (
            BrowserLinuxNavigationEvent::Redirected,
            "https://auth.example.test/authorize",
        ),
        (
            BrowserLinuxNavigationEvent::Redirected,
            "https://example.test/callback",
        ),
        (
            BrowserLinuxNavigationEvent::Committed,
            "https://example.test/callback",
        ),
    ] {
        assert_eq!(
            advance_browser_linux_navigation(&mut phase, event, url, requested),
            BrowserLinuxNavigationDecision::Pending
        );
    }
    assert_eq!(
        advance_browser_linux_navigation(
            &mut phase,
            BrowserLinuxNavigationEvent::Finished,
            "https://example.test/callback",
            requested,
        ),
        BrowserLinuxNavigationDecision::Complete("https://example.test/callback".to_string())
    );
}

#[test]
fn browser_navigation_url_equivalence_accepts_common_webview_canonicalization() {
    for (requested, observed) in [
        ("https://example.test", "https://example.test/"),
        ("https://example.test:443/docs", "https://example.test/docs"),
        (
            "http://EXAMPLE.test:80/%7euser",
            "http://example.test/~user",
        ),
        (
            "https://example.test/a%2fb?value=%7e#%61",
            "https://example.test/a%2Fb?value=~#a",
        ),
    ] {
        assert!(
            browser_navigation_urls_equivalent(requested, observed),
            "{requested} should be equivalent to {observed}"
        );
    }
}

#[test]
fn browser_navigation_url_equivalence_preserves_navigation_distinctions() {
    for (left, right) in [
        ("http://example.test/path", "https://example.test/path"),
        ("https://a.example.test/path", "https://b.example.test/path"),
        ("https://example.test:444/path", "https://example.test/path"),
        ("https://example.test/path", "https://example.test/path/"),
        ("https://example.test/a%2Fb", "https://example.test/a/b"),
        (
            "https://example.test/path?a=1",
            "https://example.test/path?a=2",
        ),
        ("https://example.test/path#a", "https://example.test/path#b"),
    ] {
        assert!(
            !browser_navigation_urls_equivalent(left, right),
            "{left} should remain distinct from {right}"
        );
    }
}

#[test]
fn linux_navigation_state_accepts_direct_canonicalization_without_weakening_redirect_policy() {
    let requested = "https://example.test/%7euser";
    let mut direct = BrowserLinuxNavigationPhase::AwaitingStart;
    assert_eq!(
        advance_browser_linux_navigation(
            &mut direct,
            BrowserLinuxNavigationEvent::Started,
            "https://example.test/~user",
            requested,
        ),
        BrowserLinuxNavigationDecision::Pending
    );
    assert_eq!(
        advance_browser_linux_navigation(
            &mut direct,
            BrowserLinuxNavigationEvent::Committed,
            "https://example.test:443/~user",
            requested,
        ),
        BrowserLinuxNavigationDecision::Pending
    );
    assert_eq!(
        advance_browser_linux_navigation(
            &mut direct,
            BrowserLinuxNavigationEvent::Finished,
            "https://example.test/~user",
            requested,
        ),
        BrowserLinuxNavigationDecision::Complete("https://example.test/~user".to_string())
    );

    let mut replacement = BrowserLinuxNavigationPhase::AwaitingStart;
    assert_eq!(
        advance_browser_linux_navigation(
            &mut replacement,
            BrowserLinuxNavigationEvent::Started,
            "https://example.test/replaced",
            requested,
        ),
        BrowserLinuxNavigationDecision::Reject(
            "browser navigation was replaced before completion".to_string()
        )
    );
}

#[test]
fn linux_navigation_state_rejects_replacement_ambiguous_evolution_and_failure() {
    let requested = "https://example.test/path";

    let mut replacement = BrowserLinuxNavigationPhase::Started;
    assert_eq!(
        advance_browser_linux_navigation(
            &mut replacement,
            BrowserLinuxNavigationEvent::Started,
            requested,
            requested,
        ),
        BrowserLinuxNavigationDecision::Reject(
            "browser navigation was replaced before completion".to_string()
        )
    );

    let mut ambiguous = BrowserLinuxNavigationPhase::Started;
    assert_eq!(
        advance_browser_linux_navigation(
            &mut ambiguous,
            BrowserLinuxNavigationEvent::Committed,
            "https://redirected.example",
            requested,
        ),
        BrowserLinuxNavigationDecision::Reject(
            "browser navigation signal order was ambiguous".to_string()
        )
    );

    let mut failure = BrowserLinuxNavigationPhase::Started;
    assert_eq!(
        advance_browser_linux_navigation(
            &mut failure,
            BrowserLinuxNavigationEvent::Failed,
            requested,
            requested,
        ),
        BrowserLinuxNavigationDecision::Reject("browser navigation failed".to_string())
    );
}

#[test]
fn windows_navigation_completion_ignores_unrelated_native_ids() {
    assert!(!browser_windows_completion_matches(None, 7));
    assert!(!browser_windows_completion_matches(Some(41), 7));
    assert!(browser_windows_completion_matches(Some(41), 41));
}

#[test]
fn browser_close_failure_preserves_live_authority() {
    let retired = std::cell::Cell::new(false);
    assert_eq!(
        close_browser_webview_transactionally(
            || Err("close failed".to_string()),
            || retired.set(true),
        ),
        Err("close failed".to_string())
    );
    assert!(!retired.get());

    close_browser_webview_transactionally(|| Ok(()), || retired.set(true)).unwrap();
    assert!(retired.get());
}

#[test]
fn browser_navigation_waiter_guard_cleans_every_early_exit_without_removing_a_successor() {
    for stage in ["ensure", "lookup", "bounds", "navigate", "timeout"] {
        let label = format!("browser-waiter-guard-{stage}");
        let token = format!("token-{stage}");
        BROWSER_NAVIGATION_WAITERS.lock().insert(
            label.clone(),
            browser_navigation_waiter("https://example.test"),
        );
        BROWSER_NAVIGATION_WAITERS
            .lock()
            .get_mut(&label)
            .unwrap()
            .token = token.clone();
        {
            let _guard = BrowserNavigationWaiterGuard {
                label: label.clone(),
                token: token.clone(),
            };
        }
        assert!(!BROWSER_NAVIGATION_WAITERS.lock().contains_key(&label));

        BROWSER_NAVIGATION_WAITERS.lock().insert(
            label.clone(),
            browser_navigation_waiter("https://example.test"),
        );
        {
            let _old_guard = BrowserNavigationWaiterGuard {
                label: label.clone(),
                token,
            };
        }
        assert!(BROWSER_NAVIGATION_WAITERS.lock().contains_key(&label));
        BROWSER_NAVIGATION_WAITERS.lock().remove(&label);
    }
}

#[test]
fn browser_navigation_setup_failure_closes_only_a_newly_created_view() {
    let closes = AtomicUsize::new(0);
    cleanup_created_browser_after_setup_failure(true, || {
        closes.fetch_add(1, Ordering::SeqCst);
        Ok(())
    });
    assert_eq!(closes.load(Ordering::SeqCst), 1);

    cleanup_created_browser_after_setup_failure(false, || {
        closes.fetch_add(1, Ordering::SeqCst);
        Ok(())
    });
    assert_eq!(closes.load(Ordering::SeqCst), 1);
}

fn assert_no_output_fields(value: &serde_json::Value) {
    match value {
        serde_json::Value::Array(values) => {
            for value in values {
                assert_no_output_fields(value);
            }
        }
        serde_json::Value::Object(values) => {
            for (key, value) in values {
                assert!(!matches!(key.as_str(), "bytes" | "data" | "payload"));
                assert_no_output_fields(value);
            }
        }
        _ => {}
    }
}

#[test]
fn pty_reader_enqueues_raw_bytes_for_the_batch_worker() {
    let pump = pty_transport::OutputPump::new("reader-test".to_string()).unwrap();
    pump_pty_reader(Cursor::new(b"ordered pty bytes".to_vec()), pump.clone()).unwrap();

    let mut emitted = None;
    assert_eq!(
        pump.emit_ready(|event| {
            emitted = Some((event.thread_id.clone(), event.sequence, event.bytes.clone()));
            Ok(())
        }),
        Ok(pty_transport::EmitOutcome::Emitted { sequence: 1 })
    );
    assert_eq!(
        emitted,
        Some(("reader-test".to_string(), 1, b"ordered pty bytes".to_vec()))
    );
}

#[cfg(unix)]
#[test]
fn unix_reader_cancellation_releases_a_blocked_pty_read() {
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 10,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let (mut reader, reader_cancellation) = prepare_pty_reader(pair.master.as_ref()).unwrap();
    let (reader_tx, reader_rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = reader_tx.send(reader.read_to_end(&mut bytes));
    });

    assert!(matches!(
        reader_rx.recv_timeout(Duration::from_millis(25)),
        Err(mpsc::RecvTimeoutError::Timeout)
    ));
    reader_cancellation.cancel().unwrap();
    reader_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("reader cancellation must release the blocked PTY read")
        .expect("cancelled PTY reader must exit cleanly");

    drop(pair.slave);
    drop(pair.master);
}

#[cfg(windows)]
#[test]
fn windows_reader_cancellation_releases_a_blocked_pty_read() {
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 10,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let (mut reader, reader_cancellation) = prepare_pty_reader(pair.master.as_ref()).unwrap();
    let reader_cancellation_for_thread = reader_cancellation.clone();
    let (reader_tx, reader_rx) = mpsc::channel();
    std::thread::spawn(move || {
        reader_cancellation_for_thread
            .install_current_thread()
            .expect("reader thread handle must be retained");
        let mut bytes = Vec::new();
        let _ = reader_tx.send(reader.read_to_end(&mut bytes));
    });

    assert!(matches!(
        reader_rx.recv_timeout(Duration::from_millis(25)),
        Err(mpsc::RecvTimeoutError::Timeout)
    ));
    reader_cancellation.cancel().unwrap();
    reader_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("reader cancellation must release the blocked PTY read")
        .expect("cancelled PTY reader must exit cleanly");

    drop(pair.slave);
    drop(pair.master);
}

#[cfg(not(windows))]
#[test]
fn pty_ack_reports_missing_invalid_duplicate_future_and_skipped_sequences() {
    assert_eq!(
        pty_ack_inner("missing-pane".to_string(), 1, None).unwrap_err(),
        "thread 'missing-pane' not found"
    );
    assert_eq!(
        pty_ack_inner("../unsafe".to_string(), 1, None).unwrap_err(),
        "thread id is unsafe"
    );

    let session = TestLivePtySession::register("ack-pane");
    session.pump.enqueue(vec![b'a']).unwrap();
    assert_eq!(
        session.pump.emit_ready(|_| Ok(())),
        Ok(pty_transport::EmitOutcome::Emitted { sequence: 1 })
    );
    session.pump.enqueue(vec![b'b']).unwrap();
    std::thread::sleep(pty_transport::VISIBLE_CADENCE + Duration::from_millis(5));
    assert_eq!(
        session.pump.emit_ready(|_| Ok(())),
        Ok(pty_transport::EmitOutcome::Emitted { sequence: 2 })
    );

    assert!(matches!(
        pty_ack_inner("ack-pane".to_string(), 1, Some(session.token.generation)).unwrap(),
        AckOutcome::Advanced {
            sequence: 1,
            bytes: 1,
            latency_micros,
        } if latency_micros >= duration_to_micros(pty_transport::VISIBLE_CADENCE)
    ));
    assert_eq!(
        pty_ack_inner("ack-pane".to_string(), 1, Some(session.token.generation)).unwrap(),
        AckOutcome::Duplicate { sequence: 1 }
    );
    assert!(matches!(
        pty_ack_inner("ack-pane".to_string(), 2, Some(session.token.generation)).unwrap(),
        AckOutcome::Advanced {
            sequence: 2,
            bytes: 1,
            ..
        }
    ));

    let skipped = TestLivePtySession::register("ack-skipped-pane");
    skipped.pump.enqueue(vec![b'a']).unwrap();
    assert_eq!(
        skipped.pump.emit_ready(|_| Ok(())),
        Ok(pty_transport::EmitOutcome::Emitted { sequence: 1 })
    );
    skipped.pump.enqueue(vec![b'b']).unwrap();
    std::thread::sleep(pty_transport::VISIBLE_CADENCE + Duration::from_millis(5));
    assert_eq!(
        skipped.pump.emit_ready(|_| Ok(())),
        Ok(pty_transport::EmitOutcome::Emitted { sequence: 2 })
    );
    assert_eq!(
        pty_ack_inner(
            "ack-skipped-pane".to_string(),
            2,
            Some(skipped.token.generation),
        )
        .unwrap_err(),
        "PTY batch acknowledgement 2 skipped expected sequence 1"
    );
    assert_eq!(
        pty_ack_inner(
            "ack-skipped-pane".to_string(),
            3,
            Some(skipped.token.generation),
        )
        .unwrap_err(),
        "PTY batch acknowledgement 3 is newer than emitted sequence 2"
    );
}

#[cfg(not(windows))]
#[test]
fn pty_set_visibility_only_updates_metrics_on_actual_transitions() {
    assert_eq!(
        pty_set_visibility_inner("missing-visibility".to_string(), false, None).unwrap_err(),
        "thread 'missing-visibility' not found"
    );

    let session = TestLivePtySession::register("visibility-pane");
    let visible_cadence = duration_to_micros(pty_transport::VISIBLE_CADENCE);
    let hidden_cadence = duration_to_micros(pty_transport::HIDDEN_CADENCE);

    let initial = pty_transport_metrics_inner(Some("visibility-pane".to_string()))
        .pop()
        .unwrap();
    assert_eq!(initial.visibility, PtyTransportVisibility::Visible);
    assert_eq!(initial.effective_cadence_micros, visible_cadence);
    assert_eq!(initial.metrics.visibility_transition_count, 0);

    pty_set_visibility_inner(
        "visibility-pane".to_string(),
        true,
        Some(session.token.generation),
    )
    .unwrap();
    let noop_visible = pty_transport_metrics_inner(Some("visibility-pane".to_string()))
        .pop()
        .unwrap();
    assert_eq!(noop_visible.visibility, PtyTransportVisibility::Visible);
    assert_eq!(noop_visible.effective_cadence_micros, visible_cadence);
    assert_eq!(noop_visible.metrics.visibility_transition_count, 0);

    pty_set_visibility_inner(
        "visibility-pane".to_string(),
        false,
        Some(session.token.generation),
    )
    .unwrap();
    let hidden = pty_transport_metrics_inner(Some("visibility-pane".to_string()))
        .pop()
        .unwrap();
    assert_eq!(hidden.visibility, PtyTransportVisibility::Hidden);
    assert_eq!(hidden.effective_cadence_micros, hidden_cadence);
    assert_eq!(hidden.metrics.visibility_transition_count, 1);

    pty_set_visibility_inner(
        "visibility-pane".to_string(),
        false,
        Some(session.token.generation),
    )
    .unwrap();
    let noop_hidden = pty_transport_metrics_inner(Some("visibility-pane".to_string()))
        .pop()
        .unwrap();
    assert_eq!(noop_hidden.visibility, PtyTransportVisibility::Hidden);
    assert_eq!(noop_hidden.effective_cadence_micros, hidden_cadence);
    assert_eq!(noop_hidden.metrics.visibility_transition_count, 1);

    drop(session);
}

#[cfg(not(windows))]
#[test]
fn pty_transport_metrics_filters_live_sessions_and_serializes_metadata_only() {
    let owned_ids = ["metrics-a", "metrics-b"];
    let first = TestLivePtySession::register("metrics-a");
    let second = TestLivePtySession::register("metrics-b");
    first.pump.enqueue(b"secret-metadata".to_vec()).unwrap();

    let mut filtered = pty_transport_metrics_inner(Some("metrics-a".to_string()));
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].thread_id, "metrics-a");
    assert_eq!(filtered[0].pending_bytes, b"secret-metadata".len());
    assert_eq!(
        filtered[0].metrics.state.bytes_accepted,
        b"secret-metadata".len() as u64
    );
    assert!(pty_transport_metrics_inner(Some("metrics-missing".to_string())).is_empty());
    assert!(pty_transport_metrics_inner(Some("../unsafe".to_string())).is_empty());

    let all = pty_transport_metrics_inner(None);
    let owned_from_all = all
        .into_iter()
        .filter(|snapshot| owned_ids.contains(&snapshot.thread_id.as_str()))
        .collect::<Vec<_>>();
    assert_eq!(
        owned_from_all
            .iter()
            .map(|snapshot| snapshot.thread_id.as_str())
            .collect::<Vec<_>>(),
        vec!["metrics-a", "metrics-b"]
    );
    assert_eq!(
        owned_from_all
            .iter()
            .find(|snapshot| snapshot.thread_id == "metrics-a")
            .unwrap(),
        &filtered[0]
    );

    let serialized = serde_json::to_value(filtered.pop().unwrap()).unwrap();
    assert_no_output_fields(&serialized);
    assert!(!serialized.to_string().contains("secret-metadata"));

    drop(second);
    assert!(pty_transport_metrics_inner(Some("metrics-b".to_string())).is_empty());
    drop(first);
    assert!(pty_transport_metrics_inner(Some("metrics-a".to_string())).is_empty());
    assert!(pty_transport_metrics_inner(None)
        .into_iter()
        .all(|snapshot| !owned_ids.contains(&snapshot.thread_id.as_str())));
}
