use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::*;

#[derive(Debug)]
struct TestClock {
    origin: Instant,
    elapsed: Mutex<Duration>,
}

impl TestClock {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            origin: Instant::now(),
            elapsed: Mutex::new(Duration::ZERO),
        })
    }

    fn advance(&self, duration: Duration) {
        let mut elapsed = self.elapsed.lock().unwrap();
        *elapsed += duration;
    }
}

impl PumpClock for TestClock {
    fn sample(&self) -> ClockSample {
        let elapsed = *self.elapsed.lock().unwrap();
        ClockSample {
            instant: self.origin + elapsed,
            micros: duration_micros(elapsed),
        }
    }
}

fn test_pump(thread_id: &str, limits: PumpLimits, clock: Arc<TestClock>) -> OutputPump {
    OutputPump::new_with_clock(thread_id.to_string(), limits, clock)
        .expect("test pump limits should be valid")
}

fn test_pump_with_generation(
    thread_id: &str,
    generation: u64,
    limits: PumpLimits,
    clock: Arc<TestClock>,
) -> OutputPump {
    OutputPump::new_with_generation_and_clock(thread_id.to_string(), generation, limits, clock)
        .expect("test pump limits should be valid")
}

fn wait_for_blocked_producers(pump: &OutputPump, expected: usize) {
    let deadline = Instant::now() + Duration::from_secs(1);
    while pump.snapshot().blocked_producers != expected {
        assert!(
            Instant::now() < deadline,
            "producer did not reach the expected blocked state"
        );
        thread::yield_now();
    }
}

fn zero_cadence_limits() -> PumpLimits {
    PumpLimits {
        visible_cadence: Duration::ZERO,
        hidden_cadence: Duration::ZERO,
        emit_retry_backoff: Duration::ZERO,
        ..PumpLimits::default()
    }
}

struct FakeExitHooks {
    clock: Arc<TestClock>,
    request_drain_elapsed: Duration,
    reader_outcome: CompletionOutcome,
    reader_elapsed: Duration,
    drain_outcome: DrainOutcome,
    drain_elapsed: Duration,
    worker_outcome: CompletionOutcome,
    worker_elapsed: Duration,
    reader_wait_budget: Option<Duration>,
    drain_wait_budget: Option<Duration>,
    worker_wait_budget: Option<Duration>,
    terminated_cleanup_budget: Option<Duration>,
    events: Vec<&'static str>,
    session_present: bool,
    timeout_count: u64,
}

impl FakeExitHooks {
    fn successful(clock: Arc<TestClock>) -> Self {
        Self {
            clock,
            request_drain_elapsed: Duration::ZERO,
            reader_outcome: CompletionOutcome::Completed,
            reader_elapsed: Duration::ZERO,
            drain_outcome: DrainOutcome::Drained,
            drain_elapsed: Duration::ZERO,
            worker_outcome: CompletionOutcome::Completed,
            worker_elapsed: Duration::ZERO,
            reader_wait_budget: None,
            drain_wait_budget: None,
            worker_wait_budget: None,
            terminated_cleanup_budget: None,
            events: Vec::new(),
            session_present: true,
            timeout_count: 0,
        }
    }

    fn advance_wait(&self, budget: Duration, elapsed: Duration, outcome: CompletionOutcome) {
        let elapsed = match outcome {
            CompletionOutcome::Completed => elapsed.min(budget),
            CompletionOutcome::TimedOut => budget,
        };
        self.clock.advance(elapsed);
    }

    fn finish_terminated_cleanup(&mut self, timeout: Duration) {
        assert!(!self.session_present);
        self.events.push("finish_terminated_cleanup");
        self.terminated_cleanup_budget = Some(timeout);
        self.clock.advance(timeout);
    }
}

impl ExitShutdownHooks for FakeExitHooks {
    fn now(&self) -> Instant {
        self.clock.sample().instant
    }

    fn request_drain(&mut self) {
        assert!(self.session_present);
        self.events.push("request_drain");
        self.clock.advance(self.request_drain_elapsed);
    }

    fn wait_for_reader(&mut self, timeout: Duration) -> CompletionOutcome {
        assert!(self.session_present);
        self.events.push("wait_reader");
        self.reader_wait_budget = Some(timeout);
        self.advance_wait(timeout, self.reader_elapsed, self.reader_outcome);
        self.reader_outcome
    }

    fn join_reader(&mut self) {
        assert!(self.session_present);
        self.events.push("join_reader");
    }

    fn wait_for_drain(&mut self, timeout: Duration) -> DrainOutcome {
        assert!(self.session_present);
        self.events.push("wait_drain");
        self.drain_wait_budget = Some(timeout);
        let elapsed = match self.drain_outcome {
            DrainOutcome::Drained | DrainOutcome::Cancelled => self.drain_elapsed.min(timeout),
            DrainOutcome::TimedOut => timeout,
        };
        self.clock.advance(elapsed);
        self.drain_outcome
    }

    fn cancel_pump(&mut self) {
        self.events.push("cancel_pump");
    }

    fn wait_for_worker(&mut self, timeout: Duration) -> CompletionOutcome {
        self.events.push("wait_worker");
        self.worker_wait_budget = Some(timeout);
        self.advance_wait(timeout, self.worker_elapsed, self.worker_outcome);
        self.worker_outcome
    }

    fn join_worker(&mut self) {
        self.events.push("join_worker");
    }

    fn record_drain_timeout(&mut self) {
        self.events.push("record_timeout");
        self.timeout_count += 1;
    }

    fn terminate_process(&mut self) {
        self.events.push("terminate_process");
    }

    fn remove_session(&mut self) {
        assert!(self.session_present);
        self.events.push("remove_session");
        self.session_present = false;
    }
}

struct BlockingProducerTimeoutHooks {
    clock: Arc<TestClock>,
    pump: OutputPump,
    session_present: bool,
}

impl ExitShutdownHooks for BlockingProducerTimeoutHooks {
    fn now(&self) -> Instant {
        self.clock.sample().instant
    }

    fn request_drain(&mut self) {
        assert!(self.session_present);
        self.pump.request_drain();
    }

    fn wait_for_reader(&mut self, timeout: Duration) -> CompletionOutcome {
        assert!(self.session_present);
        self.clock.advance(timeout);
        CompletionOutcome::TimedOut
    }

    fn join_reader(&mut self) {
        panic!("a timed-out reader must not be joined");
    }

    fn wait_for_drain(&mut self, _timeout: Duration) -> DrainOutcome {
        panic!("reader timeout must skip the drain wait");
    }

    fn cancel_pump(&mut self) {
        self.pump.cancel();
    }

    fn wait_for_worker(&mut self, _timeout: Duration) -> CompletionOutcome {
        panic!("reader timeout must skip the worker wait");
    }

    fn join_worker(&mut self) {
        panic!("reader timeout must not block joining the worker");
    }

    fn record_drain_timeout(&mut self) {
        self.pump.record_drain_timeout();
    }

    fn terminate_process(&mut self) {}

    fn remove_session(&mut self) {
        assert!(self.session_present);
        self.session_present = false;
    }
}

fn state_with_batch_bytes(max_batch_bytes: usize) -> PumpState {
    PumpState::new(PumpLimits {
        max_batch_bytes,
        ..PumpLimits::default()
    })
    .expect("test limits should be valid")
}

fn commit_next(
    state: &mut PumpState,
    now: Instant,
    visibility: PaneVisibility,
) -> Option<PtyBatch> {
    let prepared = state
        .prepare_batch(now, visibility)
        .expect("sequence should be available")?;
    Some(
        state
            .commit_prepared(prepared.sequence, now)
            .expect("prepared batch should commit"),
    )
}

#[test]
fn default_limits_match_the_transport_contract() {
    let limits = PumpLimits::default();

    assert_eq!(limits.max_pending_bytes, 2 * 1024 * 1024);
    assert_eq!(limits.max_pending_fragments, 128);
    assert_eq!(limits.max_batch_bytes, 64 * 1024);
    assert_eq!(limits.max_in_flight, 2);
    assert_eq!(limits.visible_cadence, Duration::ZERO);
    assert_eq!(limits.hidden_cadence, Duration::from_millis(100));
    assert_eq!(limits.emit_retry_backoff, Duration::from_millis(16));
    assert_eq!(limits.exit_drain_timeout, Duration::from_secs(2));
}

#[test]
fn configured_limits_can_tighten_but_not_expand_hard_bounds() {
    let limits = PumpLimits {
        max_pending_bytes: 1,
        max_pending_fragments: 1,
        max_batch_bytes: 1,
        max_in_flight: 1,
        ..PumpLimits::default()
    };
    let state = PumpState::new(limits.clone()).expect("tighter limits should be valid");
    assert_eq!(state.limits(), &limits);

    assert_eq!(
        PumpState::new(PumpLimits {
            max_in_flight: MAX_IN_FLIGHT + 1,
            ..PumpLimits::default()
        })
        .unwrap_err(),
        PumpLimitsError::ExceedsHardMaximum {
            field: "max_in_flight",
            value: MAX_IN_FLIGHT + 1,
            maximum: MAX_IN_FLIGHT
        }
    );
}

#[test]
fn batches_cross_fragment_boundaries_in_exact_byte_order() {
    let mut state = PumpState::default();
    let now = Instant::now();

    state
        .push(vec![1; MAX_BATCH_BYTES - 1])
        .expect("first fragment should fit");
    state.push(vec![2, 2]).expect("second fragment should fit");

    let first =
        commit_next(&mut state, now, PaneVisibility::Visible).expect("batch should be ready");
    assert_eq!(first.sequence, 1);
    assert_eq!(first.data.len(), MAX_BATCH_BYTES);
    assert!(first.data[..MAX_BATCH_BYTES - 1]
        .iter()
        .all(|byte| *byte == 1));
    assert_eq!(first.data[MAX_BATCH_BYTES - 1], 2);

    assert!(matches!(
        state
            .acknowledge(1, now + Duration::from_millis(1))
            .expect("exact acknowledgement should advance"),
        AckOutcome::Advanced {
            sequence: 1,
            bytes: MAX_BATCH_BYTES,
            ..
        }
    ));

    let second = commit_next(&mut state, now + VISIBLE_CADENCE, PaneVisibility::Visible)
        .expect("remaining byte should be ready");
    assert_eq!(second.sequence, 2);
    assert_eq!(second.data.as_ref(), &[2]);
}

#[test]
fn never_emits_more_than_two_unacknowledged_batches() {
    let mut state = PumpState::default();
    let now = Instant::now();
    state
        .push(vec![7; MAX_BATCH_BYTES * 3])
        .expect("input should fit pending budget");

    let first = commit_next(&mut state, now, PaneVisibility::Visible).unwrap();
    let second = commit_next(&mut state, now + VISIBLE_CADENCE, PaneVisibility::Visible).unwrap();

    assert_eq!((first.sequence, second.sequence), (1, 2));
    assert_eq!(state.in_flight_len(), MAX_IN_FLIGHT);
    assert_eq!(
        state.readiness(now + VISIBLE_CADENCE * 2, PaneVisibility::Visible),
        BatchReadiness::InFlightFull
    );
    assert!(commit_next(
        &mut state,
        now + VISIBLE_CADENCE * 2,
        PaneVisibility::Visible,
    )
    .is_none());

    state
        .acknowledge(1, now + VISIBLE_CADENCE * 2)
        .expect("oldest batch acknowledgement should advance");
    let third = commit_next(
        &mut state,
        now + VISIBLE_CADENCE * 2,
        PaneVisibility::Visible,
    )
    .expect("capacity should reopen after acknowledgement");
    assert_eq!(third.sequence, 3);
    assert_eq!(state.in_flight_len(), MAX_IN_FLIGHT);
}

#[test]
fn byte_and_fragment_budgets_block_before_they_are_exceeded() {
    let mut byte_limited = PumpState::default();
    byte_limited
        .push(vec![3; MAX_PENDING_BYTES])
        .expect("exact byte budget should be accepted");

    assert!(matches!(
        byte_limited.push(vec![4]),
        Err(PushError::WouldBlock {
            budget: CapacityBudget::Bytes,
            ..
        })
    ));
    assert_eq!(byte_limited.pending_bytes(), MAX_PENDING_BYTES);
    assert_eq!(byte_limited.pending_fragments(), 1);
    assert_eq!(
        byte_limited.metrics().bytes_accepted,
        MAX_PENDING_BYTES as u64
    );
    assert_eq!(byte_limited.metrics().push_would_block_count, 1);
    assert_eq!(
        byte_limited.metrics().pending_bytes_high_water,
        MAX_PENDING_BYTES
    );

    let mut fragment_limited = PumpState::default();
    for value in 0..MAX_PENDING_FRAGMENTS {
        fragment_limited
            .push(vec![(value % 256) as u8])
            .expect("fragment within exact budget should be accepted");
    }

    assert!(matches!(
        fragment_limited.push(vec![9]),
        Err(PushError::WouldBlock {
            budget: CapacityBudget::Fragments,
            ..
        })
    ));
    assert_eq!(fragment_limited.pending_fragments(), MAX_PENDING_FRAGMENTS);
    assert_eq!(fragment_limited.pending_bytes(), MAX_PENDING_FRAGMENTS);
    assert_eq!(
        fragment_limited.metrics().pending_fragments_high_water,
        MAX_PENDING_FRAGMENTS
    );
}

#[test]
fn acknowledgements_are_exact_idempotent_and_ordered() {
    let mut state = state_with_batch_bytes(2);
    let now = Instant::now();
    state.push(vec![1, 2, 3, 4]).unwrap();
    commit_next(&mut state, now, PaneVisibility::Visible).unwrap();
    commit_next(&mut state, now + VISIBLE_CADENCE, PaneVisibility::Visible).unwrap();

    assert_eq!(
        state.acknowledge(0, now + Duration::from_millis(20)),
        Err(AckError::Unknown { received: 0 })
    );
    assert_eq!(
        state.acknowledge(2, now + Duration::from_millis(20)),
        Err(AckError::Skipped {
            expected: 1,
            received: 2
        })
    );
    assert_eq!(
        state.acknowledge(3, now + Duration::from_millis(20)),
        Err(AckError::Future {
            highest_emitted: 2,
            received: 3
        })
    );
    assert_eq!(state.in_flight_len(), 2);
    assert_eq!(state.last_acked_sequence(), 0);

    assert!(matches!(
        state
            .acknowledge(1, now + Duration::from_millis(20))
            .unwrap(),
        AckOutcome::Advanced {
            sequence: 1,
            bytes: 2,
            ..
        }
    ));
    assert_eq!(
        state
            .acknowledge(1, now + Duration::from_millis(21))
            .unwrap(),
        AckOutcome::Duplicate { sequence: 1 }
    );
    assert!(matches!(
        state
            .acknowledge(2, now + Duration::from_millis(22))
            .unwrap(),
        AckOutcome::Advanced {
            sequence: 2,
            bytes: 2,
            ..
        }
    ));
    assert_eq!(state.last_acked_sequence(), 2);
    assert_eq!(state.in_flight_len(), 0);
}

#[test]
fn acknowledgement_time_before_emission_does_not_advance() {
    let mut state = PumpState::default();
    let emitted_at = Instant::now();
    state.push(vec![1]).unwrap();
    commit_next(&mut state, emitted_at, PaneVisibility::Visible).unwrap();

    assert_eq!(
        state.acknowledge(1, emitted_at - Duration::from_millis(1)),
        Err(AckError::ClockBeforeEmission { sequence: 1 })
    );
    assert_eq!(state.last_acked_sequence(), 0);
    assert_eq!(state.in_flight_len(), 1);
    assert_eq!(state.metrics().bytes_acknowledged, 0);
}

#[test]
fn zero_length_fragments_are_accepted_as_no_ops() {
    let mut state = PumpState::default();

    state
        .push(Vec::new())
        .expect("empty input should be a no-op");

    assert_eq!(state.pending_bytes(), 0);
    assert_eq!(state.pending_fragments(), 0);
    assert_eq!(state.metrics().bytes_accepted, 0);
    assert!(commit_next(&mut state, Instant::now(), PaneVisibility::Visible).is_none());
}

#[test]
fn one_batch_drains_multiple_fragments_and_preserves_remainders() {
    let mut state = state_with_batch_bytes(4);
    let now = Instant::now();
    state.push(b"ab".to_vec()).unwrap();
    state.push(b"cde".to_vec()).unwrap();
    state.push(b"f".to_vec()).unwrap();

    let first = commit_next(&mut state, now, PaneVisibility::Visible).unwrap();
    assert_eq!(first.data.as_ref(), b"abcd");
    assert_eq!(state.pending_bytes(), 2);
    assert_eq!(state.pending_fragments(), 2);

    state
        .acknowledge(1, now + Duration::from_millis(1))
        .unwrap();
    let second = commit_next(&mut state, now + VISIBLE_CADENCE, PaneVisibility::Visible).unwrap();
    assert_eq!(second.data.as_ref(), b"ef");
    assert_eq!(state.pending_bytes(), 0);
    assert_eq!(state.pending_fragments(), 0);
}

#[test]
fn queue_and_in_flight_accounting_changes_only_on_emit_and_ack() {
    let mut state = state_with_batch_bytes(4);
    let now = Instant::now();
    state.push(vec![1, 2, 3]).unwrap();
    state.push(vec![4, 5]).unwrap();

    assert_eq!(state.pending_bytes(), 5);
    assert_eq!(state.pending_fragments(), 2);
    assert_eq!(state.in_flight_bytes(), 0);

    commit_next(&mut state, now, PaneVisibility::Visible).unwrap();
    assert_eq!(state.pending_bytes(), 1);
    assert_eq!(state.pending_fragments(), 1);
    assert_eq!(state.in_flight_bytes(), 4);
    assert_eq!(state.metrics().bytes_emitted, 4);

    state
        .acknowledge(1, now + Duration::from_millis(3))
        .unwrap();
    assert_eq!(state.pending_bytes(), 1);
    assert_eq!(state.pending_fragments(), 1);
    assert_eq!(state.in_flight_bytes(), 0);
    assert_eq!(state.metrics().bytes_acknowledged, 4);
}

#[test]
fn cadence_gates_hidden_panes_and_leaves_visible_ones_to_acknowledgement() {
    let now = Instant::now();

    // A visible pane owes nothing to the clock: the batch it just emitted is
    // acknowledged, so the next one is ready in the same instant.
    let mut visible = state_with_batch_bytes(1);
    visible.push(vec![1, 2]).unwrap();
    commit_next(&mut visible, now, PaneVisibility::Visible).unwrap();
    assert_eq!(
        visible.readiness(now, PaneVisibility::Visible),
        BatchReadiness::Ready
    );
    visible
        .acknowledge(1, now + Duration::from_millis(1))
        .unwrap();
    assert_eq!(
        visible.readiness(now + Duration::from_millis(1), PaneVisibility::Visible),
        BatchReadiness::Ready
    );

    let mut hidden = state_with_batch_bytes(1);
    hidden.push(vec![1, 2]).unwrap();
    commit_next(&mut hidden, now, PaneVisibility::Hidden).unwrap();
    hidden
        .acknowledge(1, now + Duration::from_millis(1))
        .unwrap();
    assert_eq!(
        hidden.readiness(now + Duration::from_millis(99), PaneVisibility::Hidden),
        BatchReadiness::WaitingForCadence {
            remaining: Duration::from_millis(1)
        }
    );
    assert_eq!(
        hidden.readiness(now + Duration::from_millis(100), PaneVisibility::Hidden),
        BatchReadiness::Ready
    );
}

#[test]
fn metrics_track_averages_and_bounded_high_water_marks() {
    let mut state = PumpState::new(PumpLimits {
        max_pending_bytes: 5,
        max_pending_fragments: 2,
        max_batch_bytes: 4,
        max_in_flight: 2,
        visible_cadence: Duration::ZERO,
        hidden_cadence: Duration::ZERO,
        emit_retry_backoff: Duration::ZERO,
        exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
    })
    .unwrap();
    let now = Instant::now();

    state.push(b"abc".to_vec()).unwrap();
    state.push(b"de".to_vec()).unwrap();
    commit_next(&mut state, now, PaneVisibility::Visible).unwrap();
    state.push(b"fghi".to_vec()).unwrap();
    commit_next(&mut state, now, PaneVisibility::Visible).unwrap();

    assert_eq!(state.metrics().pending_bytes_high_water, 5);
    assert_eq!(state.metrics().pending_fragments_high_water, 2);
    assert_eq!(state.metrics().in_flight_batches_high_water, 2);
    assert_eq!(state.metrics().in_flight_bytes_high_water, 8);
    assert_eq!(state.metrics().average_batch_bytes(), Some(4.0));

    state
        .acknowledge(1, now + Duration::from_millis(5))
        .unwrap();
    state
        .acknowledge(2, now + Duration::from_millis(10))
        .unwrap();

    assert_eq!(
        state.metrics().average_ack_latency(),
        Some(Duration::from_micros(7_500))
    );
    assert_eq!(state.metrics().max_ack_latency, Duration::from_millis(10));
    assert_eq!(state.metrics().bytes_accepted, 9);
    assert_eq!(state.metrics().bytes_emitted, 8);
    assert_eq!(state.metrics().batches_emitted, 2);
    assert_eq!(state.metrics().batches_acknowledged, 2);
}

#[test]
fn failed_delivery_reuses_prepared_sequence_and_bytes_without_committing_emission() {
    let mut state = PumpState::default();
    let now = Instant::now();
    state.push(b"retry exactly".to_vec()).unwrap();

    let first_attempt = state
        .prepare_batch(now, PaneVisibility::Visible)
        .unwrap()
        .unwrap();
    let retry = state
        .prepare_batch(now + Duration::from_millis(1), PaneVisibility::Visible)
        .unwrap()
        .unwrap();

    assert_eq!(first_attempt.sequence, 1);
    assert_eq!(retry.sequence, first_attempt.sequence);
    assert_eq!(retry.data.as_ref(), first_attempt.data.as_ref());
    assert!(Arc::ptr_eq(&retry.data, &first_attempt.data));
    assert_eq!(state.in_flight_len(), 0);
    assert_eq!(state.last_emitted_at(), None);
    assert_eq!(state.metrics().bytes_emitted, 0);
    assert_eq!(state.metrics().batches_emitted, 0);
    assert_eq!(
        state.readiness(now, PaneVisibility::Visible),
        BatchReadiness::Ready
    );
}

#[test]
fn commit_after_failed_delivery_records_exactly_one_emission() {
    let mut state = PumpState::default();
    let now = Instant::now();
    state.push(b"commit once".to_vec()).unwrap();

    let first_attempt = state
        .prepare_batch(now, PaneVisibility::Visible)
        .unwrap()
        .unwrap();
    let retry = state
        .prepare_batch(now + Duration::from_millis(1), PaneVisibility::Visible)
        .unwrap()
        .unwrap();
    let committed = state
        .commit_prepared(retry.sequence, now + Duration::from_millis(2))
        .unwrap();

    assert_eq!(committed.sequence, first_attempt.sequence);
    assert!(Arc::ptr_eq(&committed.data, &first_attempt.data));
    assert_eq!(state.in_flight_len(), 1);
    assert_eq!(
        state.metrics().bytes_emitted,
        first_attempt.data.len() as u64
    );
    assert_eq!(state.metrics().batches_emitted, 1);
    assert_eq!(
        state.commit_prepared(retry.sequence, now + Duration::from_millis(3)),
        Err(CommitError::NoPreparedBatch)
    );
    assert_eq!(state.in_flight_len(), 1);
    assert_eq!(state.metrics().batches_emitted, 1);
}

#[test]
fn repeated_failed_deliveries_never_fill_the_in_flight_window() {
    let mut state = PumpState::new(PumpLimits {
        max_in_flight: 1,
        ..PumpLimits::default()
    })
    .unwrap();
    let now = Instant::now();
    state.push(b"still pending".to_vec()).unwrap();

    for attempt in 0..2 {
        let prepared = state
            .prepare_batch(
                now + Duration::from_millis(attempt),
                PaneVisibility::Visible,
            )
            .unwrap()
            .unwrap();
        assert_eq!(prepared.sequence, 1);
        assert_eq!(state.in_flight_len(), 0);
        assert_ne!(
            state.readiness(now, PaneVisibility::Visible),
            BatchReadiness::InFlightFull
        );
    }
}

#[test]
fn one_large_owned_fragment_advances_a_cursor_across_many_batches() {
    let mut state = PumpState::new(PumpLimits {
        max_pending_bytes: 10,
        max_pending_fragments: 1,
        max_batch_bytes: 3,
        max_in_flight: 1,
        visible_cadence: Duration::ZERO,
        hidden_cadence: Duration::ZERO,
        emit_retry_backoff: Duration::ZERO,
        exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
    })
    .unwrap();
    let now = Instant::now();
    state.push((0_u8..10).collect::<Vec<_>>()).unwrap();
    let mut emitted = Vec::new();

    for (batch_index, expected_consumed) in [3, 6, 9, 10].into_iter().enumerate() {
        let prepared = state
            .prepare_batch(now, PaneVisibility::Visible)
            .unwrap()
            .unwrap();
        emitted.extend_from_slice(&prepared.data);

        if expected_consumed < 10 {
            assert_eq!(
                state.oldest_queued_fragment_progress(),
                Some(PendingFragmentProgress {
                    consumed_bytes: expected_consumed,
                    remaining_bytes: 10 - expected_consumed,
                    total_bytes: 10,
                })
            );
            assert_eq!(state.pending_fragments(), 1);
        } else {
            assert_eq!(state.oldest_queued_fragment_progress(), None);
            assert_eq!(state.pending_fragments(), 1);
        }

        let sequence = prepared.sequence;
        state.commit_prepared(sequence, now).unwrap();
        state.acknowledge(sequence, now).unwrap();
        assert_eq!(sequence, batch_index as u64 + 1);
        if expected_consumed == 10 {
            assert_eq!(state.pending_fragments(), 0);
        }
    }

    assert_eq!(emitted, (0_u8..10).collect::<Vec<_>>());
    assert_eq!(state.pending_bytes(), 0);
}

#[test]
fn oversized_fragment_is_a_permanent_error_without_state_or_metric_changes() {
    let mut state = PumpState::new(PumpLimits {
        max_pending_bytes: 4,
        ..PumpLimits::default()
    })
    .unwrap();

    assert_eq!(
        state.push(vec![1, 2, 3, 4, 5]),
        Err(PushError::OversizedFragment {
            fragment: vec![1, 2, 3, 4, 5],
            incoming_bytes: 5,
            max_pending_bytes: 4,
        })
    );
    assert_eq!(state.pending_bytes(), 0);
    assert_eq!(state.pending_fragments(), 0);
    assert_eq!(state.metrics(), &PumpMetrics::default());
}

#[test]
fn transient_would_block_counts_bytes_only_after_retry_is_accepted() {
    let mut state = PumpState::new(PumpLimits {
        max_pending_bytes: 4,
        max_pending_fragments: 2,
        max_batch_bytes: 4,
        max_in_flight: 1,
        visible_cadence: Duration::ZERO,
        hidden_cadence: Duration::ZERO,
        emit_retry_backoff: Duration::ZERO,
        exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
    })
    .unwrap();
    let now = Instant::now();
    state.push(vec![1, 2, 3, 4]).unwrap();

    let retry = match state.push(vec![5]) {
        Err(PushError::WouldBlock {
            fragment,
            budget: CapacityBudget::Bytes,
            ..
        }) => fragment,
        other => panic!("expected transient byte backpressure, got {other:?}"),
    };
    assert_eq!(state.metrics().bytes_accepted, 4);
    assert_eq!(state.metrics().fragments_accepted, 1);

    let prepared = state
        .prepare_batch(now, PaneVisibility::Visible)
        .unwrap()
        .unwrap();
    state.commit_prepared(prepared.sequence, now).unwrap();
    state.acknowledge(prepared.sequence, now).unwrap();
    state.push(retry).unwrap();

    assert_eq!(state.metrics().bytes_accepted, 5);
    assert_eq!(state.metrics().fragments_accepted, 2);
    assert_eq!(state.metrics().push_would_block_count, 1);
}

#[test]
fn prepared_retention_stays_inside_pending_byte_and_fragment_budgets() {
    let mut state = PumpState::new(PumpLimits {
        max_pending_bytes: 1,
        max_pending_fragments: 1,
        max_batch_bytes: 1,
        max_in_flight: 1,
        visible_cadence: Duration::ZERO,
        hidden_cadence: Duration::ZERO,
        emit_retry_backoff: Duration::ZERO,
        exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
    })
    .unwrap();
    let now = Instant::now();
    state.push(vec![1]).unwrap();
    let prepared = state
        .prepare_batch(now, PaneVisibility::Visible)
        .unwrap()
        .unwrap();

    let retry = match state.push(vec![2]) {
        Err(PushError::WouldBlock {
            fragment,
            budget: CapacityBudget::BytesAndFragments,
            ..
        }) => fragment,
        other => panic!("prepared bytes and fragment should retain both budgets: {other:?}"),
    };
    assert_eq!(state.pending_bytes(), 1);
    assert_eq!(state.pending_fragments(), 1);

    state.commit_prepared(prepared.sequence, now).unwrap();
    state.push(retry).unwrap();
    assert_eq!(state.pending_bytes(), 1);
    assert_eq!(state.pending_fragments(), 1);
}

#[test]
fn producer_blocks_at_byte_or_fragment_budget_until_capacity_is_released() {
    let cases = [
        (
            PumpLimits {
                max_pending_bytes: 2,
                max_pending_fragments: 2,
                max_batch_bytes: 2,
                max_in_flight: 1,
                visible_cadence: Duration::ZERO,
                hidden_cadence: Duration::ZERO,
                emit_retry_backoff: Duration::ZERO,
                exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
            },
            vec![1, 2],
            vec![3],
        ),
        (
            PumpLimits {
                max_pending_bytes: 2,
                max_pending_fragments: 1,
                max_batch_bytes: 1,
                max_in_flight: 1,
                visible_cadence: Duration::ZERO,
                hidden_cadence: Duration::ZERO,
                emit_retry_backoff: Duration::ZERO,
                exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
            },
            vec![1],
            vec![2],
        ),
    ];

    for (index, (limits, initial, blocked)) in cases.into_iter().enumerate() {
        let clock = TestClock::new();
        let pump = test_pump(&format!("budget-{index}"), limits, Arc::clone(&clock));
        pump.enqueue(initial).unwrap();

        let producer_pump = pump.clone();
        let producer = thread::spawn(move || producer_pump.enqueue(blocked));
        wait_for_blocked_producers(&pump, 1);
        assert!(!producer.is_finished());

        clock.advance(Duration::from_millis(7));
        assert_eq!(
            pump.emit_ready(|_| Ok(())),
            Ok(EmitOutcome::Emitted { sequence: 1 })
        );
        producer.join().unwrap().unwrap();

        let snapshot = pump.snapshot();
        assert_eq!(snapshot.blocked_producers, 0);
        assert_eq!(snapshot.metrics.blocked_reader_count, 1);
        assert_eq!(
            snapshot.metrics.total_blocked_reader_duration,
            Duration::from_millis(7)
        );
        assert_eq!(
            snapshot.metrics.max_blocked_reader_duration,
            Duration::from_millis(7)
        );
    }
}

#[test]
fn slow_pane_does_not_consume_another_panes_queue_or_in_flight_window() {
    let clock = TestClock::new();
    let limits = PumpLimits {
        max_pending_bytes: 2,
        max_pending_fragments: 2,
        max_batch_bytes: 1,
        max_in_flight: 1,
        visible_cadence: Duration::ZERO,
        hidden_cadence: Duration::ZERO,
        emit_retry_backoff: Duration::ZERO,
        exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
    };
    let slow = test_pump("slow", limits.clone(), Arc::clone(&clock));
    let ready = test_pump("ready", limits, Arc::clone(&clock));

    slow.enqueue(vec![1, 2]).unwrap();
    assert_eq!(
        slow.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );
    assert_eq!(slow.snapshot().in_flight_batches, 1);
    assert_eq!(slow.snapshot().queued_bytes, 1);

    let mut ready_event = None;
    ready.enqueue(b"ok".to_vec()).unwrap();
    assert_eq!(
        ready.emit_ready(|event| {
            ready_event = Some((event.thread_id.clone(), event.sequence, event.bytes.clone()));
            Ok(())
        }),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );

    assert_eq!(ready_event, Some(("ready".to_string(), 1, vec![b'o'])));
    assert_eq!(ready.snapshot().in_flight_batches, 1);
    assert_eq!(ready.snapshot().queued_bytes, 1);
    assert_eq!(slow.snapshot().in_flight_batches, 1);
    assert_eq!(slow.snapshot().queued_bytes, 1);
}

#[test]
fn visibility_changes_cadence_and_wakes_only_on_actual_transitions() {
    let clock = TestClock::new();
    let pump = test_pump(
        "visibility",
        PumpLimits {
            max_batch_bytes: 1,
            ..PumpLimits::default()
        },
        Arc::clone(&clock),
    );

    assert_eq!(pump.snapshot().effective_cadence, VISIBLE_CADENCE);
    assert!(!pump.set_visibility(PaneVisibility::Visible));
    assert_eq!(pump.snapshot().metrics.visibility_transition_count, 0);

    pump.enqueue(vec![1, 2]).unwrap();
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );
    pump.acknowledge(1).unwrap();
    clock.advance(VISIBLE_CADENCE);

    assert!(pump.set_visibility(PaneVisibility::Hidden));
    let hidden = pump.snapshot();
    assert_eq!(hidden.effective_cadence, HIDDEN_CADENCE);
    assert_eq!(hidden.metrics.visibility_transition_count, 1);
    assert!(!pump.set_visibility(PaneVisibility::Hidden));
    assert_eq!(pump.snapshot().metrics.visibility_transition_count, 1);
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::NotReady(BatchReadiness::WaitingForCadence {
            remaining: HIDDEN_CADENCE - VISIBLE_CADENCE,
        }))
    );

    clock.advance(HIDDEN_CADENCE - VISIBLE_CADENCE);
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 2 })
    );
}

#[test]
fn a_visible_pane_is_paced_by_acknowledgement_credit_rather_than_the_clock() {
    let clock = TestClock::new();
    let pump = test_pump(
        "credit",
        PumpLimits {
            max_batch_bytes: 1,
            ..PumpLimits::default()
        },
        Arc::clone(&clock),
    );
    pump.enqueue(vec![1, 2, 3]).unwrap();

    // Two batches leave back to back without the clock moving at all. Under a
    // 16ms floor the second would have reported WaitingForCadence.
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 2 })
    );

    // The third waits on credit, not on time — no amount of elapsed clock
    // releases it, and the acknowledgement releases it immediately.
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::NotReady(BatchReadiness::InFlightFull))
    );
    clock.advance(Duration::from_secs(1));
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::NotReady(BatchReadiness::InFlightFull))
    );

    pump.acknowledge(1).unwrap();
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 3 })
    );
}

#[test]
fn failed_emit_reuses_sequence_and_bytes_with_a_fresh_attempt_timestamp() {
    let clock = TestClock::new();
    let pump = test_pump("retry", PumpLimits::default(), Arc::clone(&clock));
    pump.enqueue(b"retry exactly".to_vec()).unwrap();

    let mut first = None;
    assert!(matches!(
        pump.emit_ready(|event| {
            first = Some((
                event.sequence,
                event.bytes.clone(),
                event.emitted_at_micros,
            ));
            Err("transient".to_string())
        }),
        Ok(EmitOutcome::Failed {
            sequence: 1,
            error
        }) if error == "transient"
    ));
    let failed = pump.snapshot();
    assert!(failed.prepared);
    assert_eq!(failed.in_flight_batches, 0);
    assert_eq!(failed.metrics.state.bytes_emitted, 0);
    assert_eq!(failed.metrics.state.batches_emitted, 0);
    assert_eq!(failed.metrics.emit_failure_count, 1);
    assert_eq!(failed.metrics.emit_retry_count, 0);

    // The retry is held off even though a visible pane has no cadence: a
    // failed emission backs off on its own account.
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::NotReady(BatchReadiness::WaitingForCadence {
            remaining: EMIT_RETRY_BACKOFF,
        }))
    );

    clock.advance(EMIT_RETRY_BACKOFF);
    let mut retry = None;
    assert_eq!(
        pump.emit_ready(|event| {
            retry = Some((event.sequence, event.bytes.clone(), event.emitted_at_micros));
            clock.advance(Duration::from_millis(5));
            Ok(())
        }),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );

    let first = first.unwrap();
    let retry = retry.unwrap();
    assert_eq!(retry.0, first.0);
    assert_eq!(retry.1, first.1);
    assert_eq!(first.2, 0);
    assert_eq!(retry.2, duration_micros(EMIT_RETRY_BACKOFF));
    assert_eq!(
        pump.acknowledge(1),
        Ok(AckOutcome::Advanced {
            sequence: 1,
            bytes: b"retry exactly".len(),
            emitted_at: clock.origin + EMIT_RETRY_BACKOFF,
            acknowledged_at: clock.origin + EMIT_RETRY_BACKOFF + Duration::from_millis(5),
            latency: Duration::from_millis(5),
        })
    );
    let committed = pump.snapshot();
    assert!(!committed.prepared);
    assert_eq!(committed.in_flight_batches, 0);
    assert_eq!(
        committed.metrics.state.bytes_emitted,
        b"retry exactly".len() as u64
    );
    assert_eq!(committed.metrics.state.batches_emitted, 1);
    assert_eq!(committed.metrics.state.batches_acknowledged, 1);
    assert_eq!(
        committed.metrics.state.total_ack_latency,
        Duration::from_millis(5)
    );
    assert_eq!(committed.metrics.emit_failure_count, 1);
    assert_eq!(committed.metrics.emit_retry_count, 1);
}

#[test]
fn final_snapshots_survive_session_removal_with_transport_outcomes() {
    let clock = TestClock::new();
    let pump = test_pump("snapshot", zero_cadence_limits(), Arc::clone(&clock));
    pump.enqueue(vec![1]).unwrap();
    assert!(matches!(
        pump.emit_ready(|_| Err("transient".to_string())),
        Ok(EmitOutcome::Failed { sequence: 1, .. })
    ));
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );
    clock.advance(Duration::from_millis(3));
    pump.acknowledge(1).unwrap();
    pump.record_drain_timeout();

    let mut transport = pump.snapshot();
    transport.metrics.blocked_reader_count = 2;
    transport.metrics.total_blocked_reader_duration = Duration::from_millis(9);
    transport.metrics.max_blocked_reader_duration = Duration::from_millis(6);
    let final_snapshot = FinalOutputPumpSnapshot {
        key: TransportSessionKey::new("snapshot", 7),
        outcome: ExitShutdownOutcome::TimedOut,
        transport,
    };
    let mut recent = RecentOutputSnapshots::new(2).unwrap();
    recent.insert(final_snapshot.clone());
    drop(pump);

    let retained = recent
        .get(&TransportSessionKey::new("snapshot", 7))
        .expect("removed session snapshot must remain retrievable");
    assert_eq!(retained, &final_snapshot);
    assert_eq!(retained.transport.metrics.emit_failure_count, 1);
    assert_eq!(retained.transport.metrics.emit_retry_count, 1);
    assert_eq!(retained.transport.metrics.blocked_reader_count, 2);
    assert_eq!(
        retained.transport.metrics.total_blocked_reader_duration,
        Duration::from_millis(9)
    );
    assert_eq!(retained.transport.metrics.state.batches_acknowledged, 1);
    assert_eq!(
        retained.transport.metrics.state.total_ack_latency,
        Duration::from_millis(3)
    );
    assert_eq!(retained.transport.metrics.drain_timeout_count, 1);
}

#[test]
fn recent_snapshot_retention_is_bounded_and_generation_safe() {
    let pump = test_pump("same-id", zero_cadence_limits(), TestClock::new());
    let transport = pump.snapshot();
    let mut recent = RecentOutputSnapshots::new(2).unwrap();

    for generation in 1..=3 {
        recent.insert(FinalOutputPumpSnapshot {
            key: TransportSessionKey::new("same-id", generation),
            outcome: ExitShutdownOutcome::Drained,
            transport: transport.clone(),
        });
    }

    assert_eq!(recent.len(), 2);
    assert!(recent
        .get(&TransportSessionKey::new("same-id", 1))
        .is_none());
    assert_eq!(
        recent
            .get(&TransportSessionKey::new("same-id", 2))
            .unwrap()
            .key
            .generation,
        2
    );
    assert_eq!(
        recent.latest_for_thread("same-id").unwrap().key.generation,
        3
    );
    let error = RecentOutputSnapshots::new(MAX_RECENT_OUTPUT_SNAPSHOTS + 1).unwrap_err();
    assert_eq!(
        error,
        RecentSnapshotStoreError::CapacityExceedsMaximum {
            requested: MAX_RECENT_OUTPUT_SNAPSHOTS + 1,
            maximum: MAX_RECENT_OUTPUT_SNAPSHOTS,
        }
    );
}

#[test]
fn exit_drain_waits_for_queued_prepared_and_in_flight_data_and_records_timeouts() {
    let clock = TestClock::new();
    let pump = test_pump("drain", zero_cadence_limits(), Arc::clone(&clock));
    pump.enqueue(b"queued".to_vec()).unwrap();
    pump.request_drain();

    assert_eq!(
        pump.wait_for_drain_timeout(Duration::ZERO),
        DrainOutcome::TimedOut
    );
    assert_eq!(pump.snapshot().metrics.drain_timeout_count, 1);

    assert!(matches!(
        pump.emit_ready(|_| Err("not yet".to_string())),
        Ok(EmitOutcome::Failed { sequence: 1, .. })
    ));
    assert!(pump.snapshot().prepared);
    assert_eq!(
        pump.wait_for_drain_timeout(Duration::ZERO),
        DrainOutcome::TimedOut
    );

    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );
    assert_eq!(pump.snapshot().in_flight_batches, 1);
    assert_eq!(
        pump.wait_for_drain_timeout(Duration::ZERO),
        DrainOutcome::TimedOut
    );

    pump.acknowledge(1).unwrap();
    assert_eq!(
        pump.wait_for_drain_timeout(Duration::ZERO),
        DrainOutcome::Drained
    );
    let drained = pump.snapshot();
    assert!(drained.draining);
    assert!(drained.is_empty());
    assert_eq!(drained.metrics.drain_timeout_count, 3);
}

#[test]
fn exit_deadline_starts_before_waiting_for_a_blocked_reader() {
    let clock = TestClock::new();
    let mut hooks = FakeExitHooks::successful(Arc::clone(&clock));
    hooks.request_drain_elapsed = Duration::from_millis(250);
    hooks.reader_outcome = CompletionOutcome::TimedOut;

    assert_eq!(
        coordinate_exit_shutdown(&mut hooks, EXIT_DRAIN_TIMEOUT),
        ExitShutdownOutcome::TimedOut
    );
    assert_eq!(hooks.reader_wait_budget, Some(Duration::from_millis(1_750)));
    assert_eq!(
        clock.sample().instant.duration_since(clock.origin),
        EXIT_DRAIN_TIMEOUT
    );
    assert_eq!(
        hooks.events,
        vec![
            "request_drain",
            "wait_reader",
            "record_timeout",
            "terminate_process",
            "cancel_pump",
            "remove_session",
        ]
    );
}

#[test]
fn timeout_cleanup_is_deferred_until_after_the_original_exit_deadline() {
    let clock = TestClock::new();
    let mut hooks = FakeExitHooks::successful(Arc::clone(&clock));
    hooks.reader_outcome = CompletionOutcome::TimedOut;

    assert_eq!(
        coordinate_exit_shutdown(&mut hooks, EXIT_DRAIN_TIMEOUT),
        ExitShutdownOutcome::TimedOut
    );
    let observer_visible_at = clock.sample().instant.duration_since(clock.origin);
    hooks.finish_terminated_cleanup(EXIT_TERMINATION_CLEANUP_TIMEOUT);

    assert_eq!(observer_visible_at, EXIT_DRAIN_TIMEOUT);
    assert_eq!(
        clock.sample().instant.duration_since(clock.origin),
        EXIT_DRAIN_TIMEOUT + EXIT_TERMINATION_CLEANUP_TIMEOUT
    );
    assert_eq!(
        hooks.terminated_cleanup_budget,
        Some(EXIT_TERMINATION_CLEANUP_TIMEOUT)
    );
}

#[test]
fn session_remains_routable_until_reader_and_acknowledgement_drain_complete() {
    let clock = TestClock::new();
    let mut hooks = FakeExitHooks::successful(clock);
    hooks.reader_elapsed = Duration::from_millis(300);
    hooks.drain_elapsed = Duration::from_millis(400);
    hooks.worker_elapsed = Duration::from_millis(50);

    assert_eq!(
        coordinate_exit_shutdown(&mut hooks, EXIT_DRAIN_TIMEOUT),
        ExitShutdownOutcome::Drained
    );
    assert!(!hooks.session_present);
    assert_eq!(
        hooks.events,
        vec![
            "request_drain",
            "wait_reader",
            "join_reader",
            "wait_drain",
            "cancel_pump",
            "wait_worker",
            "join_worker",
            "remove_session",
        ]
    );
}

#[test]
fn completed_reader_and_acknowledged_drain_finish_without_timeout() {
    let clock = TestClock::new();
    let mut hooks = FakeExitHooks::successful(clock);
    hooks.reader_elapsed = Duration::from_millis(500);
    hooks.drain_elapsed = Duration::from_millis(1_200);
    hooks.worker_elapsed = Duration::from_millis(100);

    assert_eq!(
        coordinate_exit_shutdown(&mut hooks, EXIT_DRAIN_TIMEOUT),
        ExitShutdownOutcome::Drained
    );
    assert_eq!(hooks.reader_wait_budget, Some(EXIT_DRAIN_TIMEOUT));
    assert_eq!(hooks.drain_wait_budget, Some(Duration::from_millis(1_500)));
    assert_eq!(hooks.worker_wait_budget, Some(Duration::from_millis(300)));
    assert_eq!(hooks.timeout_count, 0);
}

#[test]
fn stop_cancellation_finishes_reader_and_worker_coordination() {
    let clock = TestClock::new();
    let mut hooks = FakeExitHooks::successful(clock);
    hooks.drain_outcome = DrainOutcome::Cancelled;

    assert_eq!(
        coordinate_exit_shutdown(&mut hooks, EXIT_DRAIN_TIMEOUT),
        ExitShutdownOutcome::Cancelled
    );
    assert_eq!(
        hooks.events,
        vec![
            "request_drain",
            "wait_reader",
            "join_reader",
            "wait_drain",
            "cancel_pump",
            "wait_worker",
            "join_worker",
            "remove_session",
        ]
    );
}

#[test]
fn timeout_cancels_pump_wakes_blocked_producer_and_records_once() {
    let clock = TestClock::new();
    let pump = test_pump(
        "timeout",
        PumpLimits {
            max_pending_bytes: 1,
            max_pending_fragments: 1,
            max_batch_bytes: 1,
            max_in_flight: 1,
            visible_cadence: Duration::ZERO,
            hidden_cadence: Duration::ZERO,
            emit_retry_backoff: Duration::ZERO,
            exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
        },
        Arc::clone(&clock),
    );
    pump.enqueue(vec![1]).unwrap();
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );
    pump.enqueue(vec![2]).unwrap();
    let producer_pump = pump.clone();
    let producer = thread::spawn(move || producer_pump.enqueue(vec![3]));
    wait_for_blocked_producers(&pump, 1);
    let mut hooks = BlockingProducerTimeoutHooks {
        clock: Arc::clone(&clock),
        pump: pump.clone(),
        session_present: true,
    };

    assert_eq!(
        coordinate_exit_shutdown(&mut hooks, EXIT_DRAIN_TIMEOUT),
        ExitShutdownOutcome::TimedOut
    );
    assert_eq!(
        producer.join().unwrap(),
        Err(EnqueueError::Cancelled { fragment: vec![3] })
    );
    let snapshot = pump.snapshot();
    assert!(snapshot.cancelled);
    assert_eq!(snapshot.blocked_producers, 0);
    assert_eq!(snapshot.metrics.drain_timeout_count, 1);
    assert_eq!(
        clock.sample().instant.duration_since(clock.origin),
        EXIT_DRAIN_TIMEOUT
    );
}

#[test]
fn acknowledgement_wakes_backpressured_producer_and_records_latency() {
    let clock = TestClock::new();
    let pump = test_pump(
        "ack",
        PumpLimits {
            max_pending_bytes: 1,
            max_pending_fragments: 1,
            max_batch_bytes: 1,
            max_in_flight: 1,
            visible_cadence: Duration::ZERO,
            hidden_cadence: Duration::ZERO,
            emit_retry_backoff: Duration::ZERO,
            exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
        },
        Arc::clone(&clock),
    );
    let (events_tx, events_rx) = mpsc::channel();
    pump.start_worker(move |event| {
        events_tx.send(event.clone()).unwrap();
        Ok(())
    })
    .unwrap();

    pump.enqueue(vec![1]).unwrap();
    let first = events_rx.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(first.sequence, 1);

    pump.enqueue(vec![2]).unwrap();
    let producer_pump = pump.clone();
    let producer = thread::spawn(move || producer_pump.enqueue(vec![3]));
    wait_for_blocked_producers(&pump, 1);

    clock.advance(Duration::from_millis(9));
    assert!(matches!(
        pump.acknowledge(1).unwrap(),
        AckOutcome::Advanced {
            sequence: 1,
            latency,
            ..
        } if latency == Duration::from_millis(9)
    ));

    let second = events_rx.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!((second.sequence, second.bytes), (2, vec![2]));
    producer.join().unwrap().unwrap();
    let snapshot = pump.snapshot();
    assert_eq!(snapshot.metrics.state.batches_acknowledged, 1);
    assert_eq!(
        snapshot.metrics.state.total_ack_latency,
        Duration::from_millis(9)
    );
    assert_eq!(
        snapshot.metrics.state.max_ack_latency,
        Duration::from_millis(9)
    );

    pump.cancel_and_join().unwrap();
}

#[test]
fn cancellation_wakes_blocked_producers_and_worker_without_leaking_threads() {
    let clock = TestClock::new();
    let pump = test_pump(
        "cancel",
        PumpLimits {
            max_pending_bytes: 1,
            max_pending_fragments: 1,
            max_batch_bytes: 1,
            max_in_flight: 1,
            visible_cadence: Duration::ZERO,
            hidden_cadence: Duration::ZERO,
            emit_retry_backoff: Duration::ZERO,
            exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
        },
        clock,
    );

    pump.enqueue(vec![1]).unwrap();
    assert_eq!(
        pump.emit_ready(|_| Ok(())),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );
    pump.enqueue(vec![2]).unwrap();
    let producer_pump = pump.clone();
    let producer = thread::spawn(move || producer_pump.enqueue(vec![3]));
    wait_for_blocked_producers(&pump, 1);

    pump.start_worker(|_| Ok(())).unwrap();
    let deadline = Instant::now() + Duration::from_secs(1);
    while !pump.snapshot().worker_running {
        assert!(Instant::now() < deadline, "pump worker did not start");
        thread::yield_now();
    }

    pump.cancel_and_join().unwrap();
    assert_eq!(
        producer.join().unwrap(),
        Err(EnqueueError::Cancelled { fragment: vec![3] })
    );
    let cancelled = pump.snapshot();
    assert!(cancelled.cancelled);
    assert!(!cancelled.worker_running);
    assert_eq!(cancelled.blocked_producers, 0);
}

#[test]
fn randomized_fragment_order_is_exact_through_enqueue_emit_and_ack() {
    let clock = TestClock::new();
    let pump = test_pump(
        "ordering",
        PumpLimits {
            max_pending_bytes: 1024,
            max_pending_fragments: 128,
            max_batch_bytes: 17,
            max_in_flight: 2,
            visible_cadence: Duration::ZERO,
            hidden_cadence: Duration::ZERO,
            emit_retry_backoff: Duration::ZERO,
            exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
        },
        clock,
    );
    let mut seed = 0x7a5b_319d_u64;
    let mut expected = Vec::new();
    for fragment_index in 0..73_u8 {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        let length = (seed as usize % 13) + 1;
        let fragment = (0..length)
            .map(|byte_index| fragment_index.wrapping_add(byte_index as u8))
            .collect::<Vec<_>>();
        expected.extend_from_slice(&fragment);
        pump.enqueue(fragment).unwrap();
    }

    let mut emitted = Vec::new();
    let mut next_sequence = 1;
    while !pump.snapshot().is_empty() {
        assert_eq!(
            pump.emit_ready(|event| {
                emitted.extend_from_slice(&event.bytes);
                Ok(())
            }),
            Ok(EmitOutcome::Emitted {
                sequence: next_sequence
            })
        );
        pump.acknowledge(next_sequence).unwrap();
        next_sequence += 1;
    }

    assert_eq!(emitted, expected);
    assert_eq!(
        pump.snapshot().metrics.state.bytes_acknowledged,
        expected.len() as u64
    );
}

#[test]
fn batch_event_metadata_is_exact_and_sequences_are_monotonic() {
    let clock = TestClock::new();
    let pump = test_pump(
        "metadata-thread",
        PumpLimits {
            max_pending_bytes: 16,
            max_pending_fragments: 4,
            max_batch_bytes: 4,
            max_in_flight: 1,
            visible_cadence: Duration::ZERO,
            hidden_cadence: Duration::ZERO,
            emit_retry_backoff: Duration::ZERO,
            exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
        },
        Arc::clone(&clock),
    );

    clock.advance(Duration::from_micros(11));
    pump.enqueue(b"ab".to_vec()).unwrap();
    clock.advance(Duration::from_micros(2));
    pump.enqueue(b"cdef".to_vec()).unwrap();
    clock.advance(Duration::from_micros(16));

    let mut first = None;
    assert_eq!(
        pump.emit_ready(|event| {
            first = Some(event.clone());
            Ok(())
        }),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );
    let first = first.unwrap();
    assert_eq!(first.thread_id, "metadata-thread");
    assert_eq!(first.generation, 0);
    assert_eq!(first.sequence, 1);
    assert_eq!(first.bytes, b"abcd");
    assert_eq!(first.byte_count, 4);
    assert_eq!(first.enqueued_at_micros, 11);
    assert_eq!(first.emitted_at_micros, 29);
    assert_eq!(first.queued_bytes, 2);
    assert_eq!(first.queue_depth, 1);

    pump.acknowledge(1).unwrap();
    let mut second = None;
    assert_eq!(
        pump.emit_ready(|event| {
            second = Some(event.clone());
            Ok(())
        }),
        Ok(EmitOutcome::Emitted { sequence: 2 })
    );
    let second = second.unwrap();
    assert_eq!(second.generation, 0);
    assert_eq!(second.sequence, 2);
    assert_eq!(second.bytes, b"ef");
    assert_eq!(second.byte_count, 2);
    assert_eq!(second.enqueued_at_micros, 13);
    assert_eq!(second.emitted_at_micros, 29);
    assert_eq!(second.queued_bytes, 0);
    assert_eq!(second.queue_depth, 0);
}

#[test]
fn batch_event_carries_the_native_session_generation() {
    let clock = TestClock::new();
    let pump = test_pump_with_generation(
        "generation-thread",
        41,
        PumpLimits {
            max_batch_bytes: 4,
            ..zero_cadence_limits()
        },
        Arc::clone(&clock),
    );
    pump.enqueue(b"output".to_vec()).unwrap();

    let mut event = None;
    assert_eq!(
        pump.emit_ready(|payload| {
            event = Some(payload.clone());
            Ok(())
        }),
        Ok(EmitOutcome::Emitted { sequence: 1 })
    );

    let event = event.expect("emitter should receive the batch");
    assert_eq!(event.thread_id, "generation-thread");
    assert_eq!(event.generation, 41);
    assert_eq!(event.bytes, b"outp");
}

#[test]
fn cancellation_during_emit_does_not_commit_the_batch() {
    let clock = TestClock::new();
    let pump = test_pump("cancel-during-emit", zero_cadence_limits(), clock);
    pump.enqueue(b"late output".to_vec()).unwrap();

    let (started_tx, started_rx) = mpsc::sync_channel(0);
    let (release_tx, release_rx) = mpsc::sync_channel(0);
    let emitting_pump = pump.clone();
    let emitter = thread::spawn(move || {
        emitting_pump.emit_ready(|_| {
            started_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            Ok(())
        })
    });

    started_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("emitter should start");
    assert!(pump.cancel());
    release_tx.send(()).unwrap();

    assert_eq!(emitter.join().unwrap(), Ok(EmitOutcome::Cancelled));
    assert_eq!(pump.snapshot().metrics.state.bytes_emitted, 0);
    assert_eq!(pump.snapshot().metrics.state.batches_emitted, 0);
}

fn batch_event_with(bytes: Vec<u8>) -> PtyDataBatchEvent {
    PtyDataBatchEvent {
        thread_id: "thread-a".to_string(),
        generation: 3,
        sequence: 7,
        byte_count: bytes.len(),
        bytes,
        enqueued_at_micros: 11,
        emitted_at_micros: 13,
        queued_bytes: 17,
        queue_depth: 1,
    }
}

#[test]
fn batch_event_carries_output_as_one_base64_string() {
    let output: Vec<u8> = (0..=255u8).chain(*b"\x1b[1;32mok\x1b[0m\r\n").collect();
    let payload = serde_json::to_value(batch_event_with(output.clone())).unwrap();

    let encoded = payload["bytesBase64"]
        .as_str()
        .expect("bytesBase64 is a string");
    use base64::Engine as _;
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .unwrap(),
        output
    );
    assert!(
        payload.get("bytes").is_none(),
        "no number array beside the string"
    );
    assert_eq!(payload["byteCount"], output.len());
    assert_eq!(payload["threadId"], "thread-a");
    assert_eq!(payload["sequence"], 7);
}

#[test]
fn batch_event_encodes_empty_and_padded_output_canonically() {
    let encode = |bytes: &[u8]| {
        serde_json::to_value(batch_event_with(bytes.to_vec())).unwrap()["bytesBase64"]
            .as_str()
            .unwrap()
            .to_string()
    };
    assert_eq!(encode(b""), "");
    assert_eq!(encode(b"a"), "YQ==");
    assert_eq!(encode(b"ab"), "YWI=");
    assert_eq!(encode(b"abc"), "YWJj");
}
