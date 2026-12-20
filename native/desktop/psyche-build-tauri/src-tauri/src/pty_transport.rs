//! Bounded terminal output between the PTY reader and the renderer.
//! `OutputPump` accepts bytes, the worker emits batches and acknowledgements
//! return credit. Visibility changes pacing. Dropping the last external handle
//! requests cancellation even when the worker still holds the shared state.

use std::collections::VecDeque;
use std::error::Error;
use std::fmt;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;

pub const MAX_PENDING_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_PENDING_FRAGMENTS: usize = 128;
pub const MAX_BATCH_BYTES: usize = 64 * 1024;
pub const MAX_IN_FLIGHT: usize = 2;
/// A visible pane is paced by acknowledgement credit — `max_in_flight` batches
/// may be outstanding, and the next one leaves the moment the client acks. It is
/// deliberately not paced by a timer: any floor here caps every display at
/// `1s / floor` no matter how fast the client consumes batches, and the 16ms
/// this used to hold capped all of them at 62.5 Hz.
pub const VISIBLE_CADENCE: Duration = Duration::ZERO;
/// A hidden pane keeps its floor. Nobody is looking at it, so trading latency
/// for idle CPU is the right bargain there.
pub const HIDDEN_CADENCE: Duration = Duration::from_millis(100);
/// How long to wait before re-attempting an emission that failed. This used to
/// borrow whatever cadence the pane's visibility implied; with the visible floor
/// gone it needs a value of its own, or a persistently failing emitter spins the
/// worker thread against a zero-length backoff.
pub const EMIT_RETRY_BACKOFF: Duration = Duration::from_millis(16);
pub const EXIT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
pub const EXIT_TERMINATION_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
pub const MAX_RECENT_OUTPUT_SNAPSHOTS: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PumpLimits {
    pub max_pending_bytes: usize,
    pub max_pending_fragments: usize,
    pub max_batch_bytes: usize,
    pub max_in_flight: usize,
    pub visible_cadence: Duration,
    pub hidden_cadence: Duration,
    pub emit_retry_backoff: Duration,
    pub exit_drain_timeout: Duration,
}

impl Default for PumpLimits {
    fn default() -> Self {
        Self {
            max_pending_bytes: MAX_PENDING_BYTES,
            max_pending_fragments: MAX_PENDING_FRAGMENTS,
            max_batch_bytes: MAX_BATCH_BYTES,
            max_in_flight: MAX_IN_FLIGHT,
            visible_cadence: VISIBLE_CADENCE,
            hidden_cadence: HIDDEN_CADENCE,
            emit_retry_backoff: EMIT_RETRY_BACKOFF,
            exit_drain_timeout: EXIT_DRAIN_TIMEOUT,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PumpLimitsError {
    Zero {
        field: &'static str,
    },
    ExceedsHardMaximum {
        field: &'static str,
        value: usize,
        maximum: usize,
    },
}

impl fmt::Display for PumpLimitsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Zero { field } => write!(formatter, "{field} must be greater than zero"),
            Self::ExceedsHardMaximum {
                field,
                value,
                maximum,
            } => write!(
                formatter,
                "{field} value {value} exceeds the hard maximum {maximum}"
            ),
        }
    }
}

impl Error for PumpLimitsError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CapacityBudget {
    Bytes,
    Fragments,
    BytesAndFragments,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PushError {
    OversizedFragment {
        fragment: Vec<u8>,
        incoming_bytes: usize,
        max_pending_bytes: usize,
    },
    WouldBlock {
        fragment: Vec<u8>,
        budget: CapacityBudget,
        pending_bytes: usize,
        pending_fragments: usize,
        incoming_bytes: usize,
    },
}

impl fmt::Display for PushError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OversizedFragment {
                incoming_bytes,
                max_pending_bytes,
                ..
            } => write!(
                formatter,
                "PTY fragment contains {incoming_bytes} bytes and can never fit the \
                 {max_pending_bytes}-byte pending budget"
            ),
            Self::WouldBlock {
                budget,
                pending_bytes,
                pending_fragments,
                incoming_bytes,
                ..
            } => write!(
                formatter,
                "PTY queue would exceed {budget:?} budget \
                 ({pending_bytes} bytes, {pending_fragments} fragments, \
                 {incoming_bytes} incoming bytes)"
            ),
        }
    }
}

impl Error for PushError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PaneVisibility {
    Visible,
    Hidden,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BatchReadiness {
    Empty,
    InFlightFull,
    WaitingForCadence { remaining: Duration },
    Ready,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedBatch {
    pub sequence: u64,
    pub data: Arc<[u8]>,
    pub enqueued_at_micros: u64,
    pub queued_bytes: usize,
    pub queue_depth: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PtyBatch {
    pub sequence: u64,
    pub data: Arc<[u8]>,
    pub emitted_at: Instant,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PrepareError {
    SequenceExhausted,
}

impl fmt::Display for PrepareError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SequenceExhausted => formatter.write_str("PTY batch sequence space exhausted"),
        }
    }
}

impl Error for PrepareError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommitError {
    NoPreparedBatch,
    SequenceMismatch { expected: u64, received: u64 },
    InFlightFull,
}

impl fmt::Display for CommitError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoPreparedBatch => formatter.write_str("no PTY batch is prepared"),
            Self::SequenceMismatch { expected, received } => write!(
                formatter,
                "prepared PTY batch sequence is {expected}, not {received}"
            ),
            Self::InFlightFull => formatter.write_str("PTY in-flight batch window is full"),
        }
    }
}

impl Error for CommitError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AckOutcome {
    Advanced {
        sequence: u64,
        bytes: usize,
        emitted_at: Instant,
        acknowledged_at: Instant,
        latency: Duration,
    },
    Duplicate {
        sequence: u64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AckError {
    Unknown { received: u64 },
    Skipped { expected: u64, received: u64 },
    Future { highest_emitted: u64, received: u64 },
    ClockBeforeEmission { sequence: u64 },
}

impl fmt::Display for AckError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unknown { received } => {
                write!(formatter, "unknown PTY batch acknowledgement {received}")
            }
            Self::Skipped { expected, received } => write!(
                formatter,
                "PTY batch acknowledgement {received} skipped expected sequence {expected}"
            ),
            Self::Future {
                highest_emitted,
                received,
            } => write!(
                formatter,
                "PTY batch acknowledgement {received} is newer than emitted sequence \
                 {highest_emitted}"
            ),
            Self::ClockBeforeEmission { sequence } => write!(
                formatter,
                "acknowledgement time precedes emission for PTY batch {sequence}"
            ),
        }
    }
}

impl Error for AckError {}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PumpMetrics {
    pub bytes_accepted: u64,
    pub fragments_accepted: u64,
    pub bytes_emitted: u64,
    pub batches_emitted: u64,
    pub bytes_acknowledged: u64,
    pub batches_acknowledged: u64,
    pub push_would_block_count: u64,
    pub pending_bytes_high_water: usize,
    pub pending_fragments_high_water: usize,
    pub in_flight_batches_high_water: usize,
    pub in_flight_bytes_high_water: usize,
    pub total_ack_latency: Duration,
    pub max_ack_latency: Duration,
}

impl PumpMetrics {
    pub fn average_batch_bytes(&self) -> Option<f64> {
        (self.batches_emitted != 0).then(|| self.bytes_emitted as f64 / self.batches_emitted as f64)
    }

    pub fn average_ack_latency(&self) -> Option<Duration> {
        if self.batches_acknowledged == 0 {
            return None;
        }

        let average_nanos =
            self.total_ack_latency.as_nanos() / u128::from(self.batches_acknowledged);
        let seconds = average_nanos / 1_000_000_000;
        if seconds > u128::from(u64::MAX) {
            return Some(Duration::MAX);
        }

        Some(Duration::new(
            seconds as u64,
            (average_nanos % 1_000_000_000) as u32,
        ))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PendingFragmentProgress {
    pub consumed_bytes: usize,
    pub remaining_bytes: usize,
    pub total_bytes: usize,
}

#[derive(Debug)]
struct PendingFragment {
    data: Vec<u8>,
    consumed_bytes: usize,
    enqueued_at_micros: u64,
}

impl PendingFragment {
    fn new(data: Vec<u8>, enqueued_at_micros: u64) -> Self {
        Self {
            data,
            consumed_bytes: 0,
            enqueued_at_micros,
        }
    }

    fn remaining(&self) -> &[u8] {
        &self.data[self.consumed_bytes..]
    }

    fn progress(&self) -> PendingFragmentProgress {
        PendingFragmentProgress {
            consumed_bytes: self.consumed_bytes,
            remaining_bytes: self.data.len() - self.consumed_bytes,
            total_bytes: self.data.len(),
        }
    }
}

#[derive(Debug)]
struct PreparedEmission {
    batch: PreparedBatch,
    completed_fragments: usize,
}

#[derive(Debug)]
pub struct PumpState {
    limits: PumpLimits,
    pending: VecDeque<PendingFragment>,
    queued_bytes: usize,
    pending_bytes: usize,
    pending_fragments: usize,
    prepared: Option<PreparedEmission>,
    in_flight: VecDeque<PtyBatch>,
    in_flight_bytes: usize,
    last_emitted_at: Option<Instant>,
    last_emitted_sequence: u64,
    last_acked_sequence: u64,
    metrics: PumpMetrics,
}

impl Default for PumpState {
    fn default() -> Self {
        Self::new(PumpLimits::default()).expect("default PTY pump limits must be valid")
    }
}

impl PumpState {
    pub fn new(limits: PumpLimits) -> Result<Self, PumpLimitsError> {
        validate_limit(
            "max_pending_bytes",
            limits.max_pending_bytes,
            MAX_PENDING_BYTES,
        )?;
        validate_limit(
            "max_pending_fragments",
            limits.max_pending_fragments,
            MAX_PENDING_FRAGMENTS,
        )?;
        validate_limit("max_batch_bytes", limits.max_batch_bytes, MAX_BATCH_BYTES)?;
        validate_limit("max_in_flight", limits.max_in_flight, MAX_IN_FLIGHT)?;

        Ok(Self {
            limits,
            pending: VecDeque::new(),
            queued_bytes: 0,
            pending_bytes: 0,
            pending_fragments: 0,
            prepared: None,
            in_flight: VecDeque::new(),
            in_flight_bytes: 0,
            last_emitted_at: None,
            last_emitted_sequence: 0,
            last_acked_sequence: 0,
            metrics: PumpMetrics::default(),
        })
    }

    pub fn limits(&self) -> &PumpLimits {
        &self.limits
    }

    pub fn metrics(&self) -> &PumpMetrics {
        &self.metrics
    }

    pub fn pending_bytes(&self) -> usize {
        self.pending_bytes
    }

    pub fn pending_fragments(&self) -> usize {
        self.pending_fragments
    }

    pub fn queued_bytes(&self) -> usize {
        self.queued_bytes
    }

    pub fn queue_depth(&self) -> usize {
        self.pending.len()
    }

    pub fn has_prepared(&self) -> bool {
        self.prepared.is_some()
    }

    pub fn is_empty(&self) -> bool {
        self.pending_bytes == 0 && self.prepared.is_none() && self.in_flight.is_empty()
    }

    pub fn oldest_queued_fragment_progress(&self) -> Option<PendingFragmentProgress> {
        self.pending.front().map(PendingFragment::progress)
    }

    pub fn in_flight_len(&self) -> usize {
        self.in_flight.len()
    }

    pub fn in_flight_bytes(&self) -> usize {
        self.in_flight_bytes
    }

    pub fn last_acked_sequence(&self) -> u64 {
        self.last_acked_sequence
    }

    pub fn last_emitted_at(&self) -> Option<Instant> {
        self.last_emitted_at
    }

    pub fn push(&mut self, fragment: Vec<u8>) -> Result<(), PushError> {
        self.push_at(fragment, 0)
    }

    fn push_at(&mut self, fragment: Vec<u8>, enqueued_at_micros: u64) -> Result<(), PushError> {
        if fragment.is_empty() {
            return Ok(());
        }

        let incoming_bytes = fragment.len();
        if incoming_bytes > self.limits.max_pending_bytes {
            return Err(PushError::OversizedFragment {
                fragment,
                incoming_bytes,
                max_pending_bytes: self.limits.max_pending_bytes,
            });
        }

        let next_bytes = self.pending_bytes.checked_add(fragment.len());
        let exceeds_bytes = next_bytes
            .map(|bytes| bytes > self.limits.max_pending_bytes)
            .unwrap_or(true);
        let exceeds_fragments = self.pending_fragments >= self.limits.max_pending_fragments;

        if exceeds_bytes || exceeds_fragments {
            self.metrics.push_would_block_count =
                self.metrics.push_would_block_count.saturating_add(1);
            let budget = match (exceeds_bytes, exceeds_fragments) {
                (true, true) => CapacityBudget::BytesAndFragments,
                (true, false) => CapacityBudget::Bytes,
                (false, true) => CapacityBudget::Fragments,
                (false, false) => unreachable!("a budget must be exceeded"),
            };
            return Err(PushError::WouldBlock {
                fragment,
                budget,
                pending_bytes: self.pending_bytes,
                pending_fragments: self.pending_fragments,
                incoming_bytes,
            });
        }

        let fragment_bytes = fragment.len();
        self.pending
            .push_back(PendingFragment::new(fragment, enqueued_at_micros));
        self.queued_bytes += fragment_bytes;
        self.pending_bytes = next_bytes.expect("checked above");
        self.pending_fragments += 1;
        self.metrics.bytes_accepted = self
            .metrics
            .bytes_accepted
            .saturating_add(fragment_bytes as u64);
        self.metrics.fragments_accepted = self.metrics.fragments_accepted.saturating_add(1);
        self.metrics.pending_bytes_high_water = self
            .metrics
            .pending_bytes_high_water
            .max(self.pending_bytes);
        self.metrics.pending_fragments_high_water = self
            .metrics
            .pending_fragments_high_water
            .max(self.pending_fragments);

        Ok(())
    }

    pub fn readiness(&self, now: Instant, visibility: PaneVisibility) -> BatchReadiness {
        if self.prepared.is_some() {
            return BatchReadiness::Ready;
        }
        if self.queued_bytes == 0 {
            return BatchReadiness::Empty;
        }
        if self.in_flight.len() >= self.limits.max_in_flight {
            return BatchReadiness::InFlightFull;
        }

        let Some(last_emitted_at) = self.last_emitted_at else {
            return BatchReadiness::Ready;
        };
        let cadence = match visibility {
            PaneVisibility::Visible => self.limits.visible_cadence,
            PaneVisibility::Hidden => self.limits.hidden_cadence,
        };
        let elapsed = now
            .checked_duration_since(last_emitted_at)
            .unwrap_or(Duration::ZERO);
        if elapsed < cadence {
            return BatchReadiness::WaitingForCadence {
                remaining: cadence - elapsed,
            };
        }

        BatchReadiness::Ready
    }

    /// Repeated calls return the same prepared batch until it is committed.
    ///
    /// Preparation advances fragment cursors but does not advance cadence,
    /// sequence state, in-flight occupancy, or emission metrics.
    pub fn prepare_batch(
        &mut self,
        now: Instant,
        visibility: PaneVisibility,
    ) -> Result<Option<PreparedBatch>, PrepareError> {
        if let Some(prepared) = &self.prepared {
            return Ok(Some(prepared.batch.clone()));
        }
        if self.readiness(now, visibility) != BatchReadiness::Ready {
            return Ok(None);
        }

        let sequence = self
            .last_emitted_sequence
            .checked_add(1)
            .ok_or(PrepareError::SequenceExhausted)?;
        let enqueued_at_micros = self
            .pending
            .front()
            .expect("queued byte accounting guarantees a fragment")
            .enqueued_at_micros;
        let batch_bytes = self.queued_bytes.min(self.limits.max_batch_bytes);
        let mut data = Vec::with_capacity(batch_bytes);
        let mut completed_fragments = 0;

        while data.len() < batch_bytes {
            let fragment_completed = {
                let fragment = self
                    .pending
                    .front_mut()
                    .expect("pending byte accounting guarantees a fragment");
                let remaining = batch_bytes - data.len();
                let copied_bytes = fragment.remaining().len().min(remaining);
                data.extend_from_slice(&fragment.remaining()[..copied_bytes]);
                fragment.consumed_bytes += copied_bytes;
                self.queued_bytes -= copied_bytes;
                fragment.remaining().is_empty()
            };
            if fragment_completed {
                self.pending.pop_front();
                completed_fragments += 1;
            }
        }

        let prepared = PreparedBatch {
            sequence,
            data: data.into(),
            enqueued_at_micros,
            queued_bytes: self.queued_bytes,
            queue_depth: self.pending.len(),
        };
        self.prepared = Some(PreparedEmission {
            batch: prepared.clone(),
            completed_fragments,
        });

        Ok(Some(prepared))
    }

    /// Records a successfully delivered prepared batch as emitted and in flight.
    pub fn commit_prepared(
        &mut self,
        sequence: u64,
        emitted_at: Instant,
    ) -> Result<PtyBatch, CommitError> {
        let prepared = self.prepared.as_ref().ok_or(CommitError::NoPreparedBatch)?;
        if sequence != prepared.batch.sequence {
            return Err(CommitError::SequenceMismatch {
                expected: prepared.batch.sequence,
                received: sequence,
            });
        }
        if self.in_flight.len() >= self.limits.max_in_flight {
            return Err(CommitError::InFlightFull);
        }

        let prepared = self
            .prepared
            .take()
            .expect("prepared batch was validated above");
        let batch = PtyBatch {
            sequence: prepared.batch.sequence,
            data: prepared.batch.data,
            emitted_at,
        };

        self.pending_bytes -= batch.data.len();
        self.pending_fragments -= prepared.completed_fragments;
        self.in_flight_bytes += batch.data.len();
        self.in_flight.push_back(batch.clone());
        self.last_emitted_at = Some(emitted_at);
        self.last_emitted_sequence = batch.sequence;
        self.metrics.bytes_emitted = self
            .metrics
            .bytes_emitted
            .saturating_add(batch.data.len() as u64);
        self.metrics.batches_emitted = self.metrics.batches_emitted.saturating_add(1);
        self.metrics.in_flight_batches_high_water = self
            .metrics
            .in_flight_batches_high_water
            .max(self.in_flight.len());
        self.metrics.in_flight_bytes_high_water = self
            .metrics
            .in_flight_bytes_high_water
            .max(self.in_flight_bytes);

        Ok(batch)
    }

    pub fn acknowledge(
        &mut self,
        sequence: u64,
        acknowledged_at: Instant,
    ) -> Result<AckOutcome, AckError> {
        if sequence == 0 {
            return Err(AckError::Unknown { received: sequence });
        }
        if sequence <= self.last_acked_sequence {
            return Ok(AckOutcome::Duplicate { sequence });
        }
        if sequence > self.last_emitted_sequence {
            return Err(AckError::Future {
                highest_emitted: self.last_emitted_sequence,
                received: sequence,
            });
        }

        let expected = self
            .in_flight
            .front()
            .map(|batch| batch.sequence)
            .ok_or(AckError::Unknown { received: sequence })?;
        if sequence != expected {
            return Err(AckError::Skipped {
                expected,
                received: sequence,
            });
        }

        let batch = self
            .in_flight
            .front()
            .expect("expected sequence came from the front");
        let latency = acknowledged_at
            .checked_duration_since(batch.emitted_at)
            .ok_or(AckError::ClockBeforeEmission {
                sequence: batch.sequence,
            })?;
        let batch = self
            .in_flight
            .pop_front()
            .expect("validated acknowledgement must have an in-flight batch");

        self.in_flight_bytes -= batch.data.len();
        self.last_acked_sequence = sequence;
        self.metrics.bytes_acknowledged = self
            .metrics
            .bytes_acknowledged
            .saturating_add(batch.data.len() as u64);
        self.metrics.batches_acknowledged = self.metrics.batches_acknowledged.saturating_add(1);
        self.metrics.total_ack_latency = self
            .metrics
            .total_ack_latency
            .checked_add(latency)
            .unwrap_or(Duration::MAX);
        self.metrics.max_ack_latency = self.metrics.max_ack_latency.max(latency);

        Ok(AckOutcome::Advanced {
            sequence,
            bytes: batch.data.len(),
            emitted_at: batch.emitted_at,
            acknowledged_at,
            latency,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyDataBatchEvent {
    pub thread_id: String,
    pub generation: u64,
    pub sequence: u64,
    /// Crosses to the page as `bytesBase64`; see [`serialize_base64`].
    #[serde(rename = "bytesBase64", serialize_with = "serialize_base64")]
    pub bytes: Vec<u8>,
    pub byte_count: usize,
    pub enqueued_at_micros: u64,
    pub emitted_at_micros: u64,
    pub queued_bytes: usize,
    pub queue_depth: usize,
}

/// Writes PTY output as one standard, padded base64 string.
///
/// Tauri delivers an event by evaluating its JSON payload as script in the
/// page. Serialized as an array of numbers, a 64 KiB batch becomes about
/// 220 KB of source that the page parses into a 65,536-element array before
/// copying it into a `Uint8Array`. Base64 is about 87 KB of source, and WebKit
/// decodes it natively.
fn serialize_base64<S: serde::Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    use base64::Engine as _;
    serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct ClockSample {
    pub instant: Instant,
    pub micros: u64,
}

pub(crate) trait PumpClock: Send + Sync {
    fn sample(&self) -> ClockSample;
}

#[derive(Debug)]
struct SystemPumpClock {
    origin: Instant,
}

impl SystemPumpClock {
    fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl PumpClock for SystemPumpClock {
    fn sample(&self) -> ClockSample {
        let instant = Instant::now();
        ClockSample {
            instant,
            micros: duration_micros(
                instant
                    .checked_duration_since(self.origin)
                    .unwrap_or(Duration::ZERO),
            ),
        }
    }
}

fn duration_micros(duration: Duration) -> u64 {
    duration.as_micros().min(u128::from(u64::MAX)) as u64
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnqueueError {
    OversizedFragment {
        fragment: Vec<u8>,
        incoming_bytes: usize,
        max_pending_bytes: usize,
    },
    Cancelled {
        fragment: Vec<u8>,
    },
}

impl fmt::Display for EnqueueError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OversizedFragment {
                incoming_bytes,
                max_pending_bytes,
                ..
            } => write!(
                formatter,
                "PTY fragment contains {incoming_bytes} bytes and can never fit the \
                 {max_pending_bytes}-byte pending budget"
            ),
            Self::Cancelled { .. } => formatter.write_str("PTY output pump is cancelled"),
        }
    }
}

impl Error for EnqueueError {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OutputPumpError {
    Prepare(PrepareError),
    Commit(CommitError),
}

impl fmt::Display for OutputPumpError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Prepare(error) => error.fmt(formatter),
            Self::Commit(error) => error.fmt(formatter),
        }
    }
}

impl Error for OutputPumpError {}

impl From<PrepareError> for OutputPumpError {
    fn from(error: PrepareError) -> Self {
        Self::Prepare(error)
    }
}

impl From<CommitError> for OutputPumpError {
    fn from(error: CommitError) -> Self {
        Self::Commit(error)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EmitOutcome {
    Emitted { sequence: u64 },
    Failed { sequence: u64, error: String },
    NotReady(BatchReadiness),
    Busy,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrainOutcome {
    Drained,
    TimedOut,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CompletionOutcome {
    Completed,
    TimedOut,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitShutdownOutcome {
    Drained,
    TimedOut,
    Cancelled,
}

pub(crate) trait ExitShutdownHooks {
    fn now(&self) -> Instant;
    fn request_drain(&mut self);
    fn wait_for_reader(&mut self, timeout: Duration) -> CompletionOutcome;
    fn join_reader(&mut self);
    fn wait_for_drain(&mut self, timeout: Duration) -> DrainOutcome;
    fn cancel_pump(&mut self);
    fn wait_for_worker(&mut self, timeout: Duration) -> CompletionOutcome;
    fn join_worker(&mut self);
    fn record_drain_timeout(&mut self);
    fn terminate_process(&mut self);
    fn remove_session(&mut self);
}

pub(crate) fn coordinate_exit_shutdown<H: ExitShutdownHooks>(
    hooks: &mut H,
    timeout: Duration,
) -> ExitShutdownOutcome {
    let started_at = hooks.now();
    let deadline = started_at.checked_add(timeout).unwrap_or(started_at);
    hooks.request_drain();

    if hooks.wait_for_reader(remaining_until(hooks.now(), deadline)) == CompletionOutcome::TimedOut
    {
        return timeout_exit_shutdown(hooks);
    }
    hooks.join_reader();

    match hooks.wait_for_drain(remaining_until(hooks.now(), deadline)) {
        DrainOutcome::Drained => {}
        DrainOutcome::TimedOut => return timeout_exit_shutdown(hooks),
        DrainOutcome::Cancelled => return cancel_exit_shutdown(hooks, deadline),
    }

    hooks.cancel_pump();
    if hooks.wait_for_worker(remaining_until(hooks.now(), deadline)) == CompletionOutcome::TimedOut
    {
        return timeout_exit_shutdown(hooks);
    }
    hooks.join_worker();
    hooks.remove_session();
    ExitShutdownOutcome::Drained
}

fn remaining_until(now: Instant, deadline: Instant) -> Duration {
    deadline
        .checked_duration_since(now)
        .unwrap_or(Duration::ZERO)
}

fn timeout_exit_shutdown<H: ExitShutdownHooks>(hooks: &mut H) -> ExitShutdownOutcome {
    hooks.record_drain_timeout();
    hooks.terminate_process();
    hooks.cancel_pump();
    hooks.remove_session();
    ExitShutdownOutcome::TimedOut
}

fn cancel_exit_shutdown<H: ExitShutdownHooks>(
    hooks: &mut H,
    deadline: Instant,
) -> ExitShutdownOutcome {
    hooks.cancel_pump();
    if hooks.wait_for_worker(remaining_until(hooks.now(), deadline)) == CompletionOutcome::TimedOut
    {
        return timeout_exit_shutdown(hooks);
    }
    hooks.join_worker();
    hooks.remove_session();
    ExitShutdownOutcome::Cancelled
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct RuntimePumpMetrics {
    blocked_reader_count: u64,
    total_blocked_reader_duration: Duration,
    max_blocked_reader_duration: Duration,
    emit_failure_count: u64,
    emit_retry_count: u64,
    visibility_transition_count: u64,
    drain_timeout_count: u64,
    worker_error_count: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutputPumpMetrics {
    pub state: PumpMetrics,
    pub blocked_reader_count: u64,
    pub total_blocked_reader_duration: Duration,
    pub max_blocked_reader_duration: Duration,
    pub emit_failure_count: u64,
    pub emit_retry_count: u64,
    pub visibility_transition_count: u64,
    pub drain_timeout_count: u64,
    pub worker_error_count: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutputPumpSnapshot {
    pub thread_id: String,
    pub pending_bytes: usize,
    pub pending_fragments: usize,
    pub queued_bytes: usize,
    pub queue_depth: usize,
    pub prepared: bool,
    pub in_flight_batches: usize,
    pub in_flight_bytes: usize,
    pub last_acked_sequence: u64,
    pub blocked_producers: usize,
    pub visibility: PaneVisibility,
    pub effective_cadence: Duration,
    pub draining: bool,
    pub cancelled: bool,
    pub worker_running: bool,
    pub metrics: OutputPumpMetrics,
}

impl OutputPumpSnapshot {
    pub fn is_empty(&self) -> bool {
        self.pending_bytes == 0 && !self.prepared && self.in_flight_batches == 0
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TransportSessionKey {
    pub thread_id: String,
    pub generation: u64,
}

impl TransportSessionKey {
    pub fn new(thread_id: impl Into<String>, generation: u64) -> Self {
        Self {
            thread_id: thread_id.into(),
            generation,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FinalOutputPumpSnapshot {
    pub key: TransportSessionKey,
    pub outcome: ExitShutdownOutcome,
    pub transport: OutputPumpSnapshot,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RecentSnapshotStoreError {
    ZeroCapacity,
    CapacityExceedsMaximum { requested: usize, maximum: usize },
}

impl fmt::Display for RecentSnapshotStoreError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ZeroCapacity => formatter.write_str("recent snapshot capacity must be non-zero"),
            Self::CapacityExceedsMaximum { requested, maximum } => write!(
                formatter,
                "recent snapshot capacity {requested} exceeds maximum {maximum}"
            ),
        }
    }
}

impl Error for RecentSnapshotStoreError {}

#[derive(Debug)]
pub struct RecentOutputSnapshots {
    capacity: usize,
    entries: VecDeque<FinalOutputPumpSnapshot>,
}

impl Default for RecentOutputSnapshots {
    fn default() -> Self {
        Self::new(MAX_RECENT_OUTPUT_SNAPSHOTS)
            .expect("default recent PTY snapshot capacity must be valid")
    }
}

impl RecentOutputSnapshots {
    pub fn new(capacity: usize) -> Result<Self, RecentSnapshotStoreError> {
        if capacity == 0 {
            return Err(RecentSnapshotStoreError::ZeroCapacity);
        }
        if capacity > MAX_RECENT_OUTPUT_SNAPSHOTS {
            return Err(RecentSnapshotStoreError::CapacityExceedsMaximum {
                requested: capacity,
                maximum: MAX_RECENT_OUTPUT_SNAPSHOTS,
            });
        }
        Ok(Self {
            capacity,
            entries: VecDeque::with_capacity(capacity),
        })
    }

    pub fn insert(&mut self, snapshot: FinalOutputPumpSnapshot) {
        if let Some(position) = self
            .entries
            .iter()
            .position(|existing| existing.key == snapshot.key)
        {
            self.entries.remove(position);
        }
        while self.entries.len() >= self.capacity {
            self.entries.pop_front();
        }
        self.entries.push_back(snapshot);
    }

    pub fn get(&self, key: &TransportSessionKey) -> Option<&FinalOutputPumpSnapshot> {
        self.entries.iter().find(|snapshot| &snapshot.key == key)
    }

    pub fn latest_for_thread(&self, thread_id: &str) -> Option<&FinalOutputPumpSnapshot> {
        self.entries
            .iter()
            .rev()
            .find(|snapshot| snapshot.key.thread_id == thread_id)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[derive(Debug)]
struct CachedPreparedEvent {
    prepared: PreparedBatch,
    failed_attempts: u64,
    last_attempt_at: Option<Instant>,
}

#[derive(Debug)]
struct SynchronizedPumpState {
    state: PumpState,
    prepared_event: Option<CachedPreparedEvent>,
    visibility: PaneVisibility,
    blocked_producers: usize,
    draining: bool,
    cancelled: bool,
    worker_running: bool,
    emit_in_progress: bool,
    metrics: RuntimePumpMetrics,
}

struct OutputPumpShared {
    thread_id: String,
    generation: u64,
    clock: Arc<dyn PumpClock>,
    state: Mutex<SynchronizedPumpState>,
    wake: Condvar,
    worker: Mutex<Option<JoinHandle<()>>>,
}

struct WorkerRunningGuard {
    shared: Weak<OutputPumpShared>,
}

impl Drop for WorkerRunningGuard {
    fn drop(&mut self) {
        let Some(shared) = self.shared.upgrade() else {
            return;
        };
        lock_unpoisoned(&shared.state).worker_running = false;
        shared.wake.notify_all();
    }
}

#[derive(Clone)]
pub struct OutputPump {
    shared: Arc<OutputPumpShared>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkerStartError {
    AlreadyStarted,
    Cancelled,
    Spawn(String),
}

impl fmt::Display for WorkerStartError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AlreadyStarted => formatter.write_str("PTY output pump worker already started"),
            Self::Cancelled => formatter.write_str("PTY output pump is cancelled"),
            Self::Spawn(error) => write!(formatter, "failed to start PTY output pump: {error}"),
        }
    }
}

impl Error for WorkerStartError {}

impl OutputPump {
    pub fn new(thread_id: String) -> Result<Self, PumpLimitsError> {
        Self::new_with_generation_and_clock(
            thread_id,
            0,
            PumpLimits::default(),
            Arc::new(SystemPumpClock::new()),
        )
    }

    pub(crate) fn new_with_clock(
        thread_id: String,
        limits: PumpLimits,
        clock: Arc<dyn PumpClock>,
    ) -> Result<Self, PumpLimitsError> {
        Self::new_with_generation_and_clock(thread_id, 0, limits, clock)
    }

    pub(crate) fn new_with_generation(
        thread_id: String,
        generation: u64,
    ) -> Result<Self, PumpLimitsError> {
        Self::new_with_generation_and_clock(
            thread_id,
            generation,
            PumpLimits::default(),
            Arc::new(SystemPumpClock::new()),
        )
    }

    fn new_with_generation_and_clock(
        thread_id: String,
        generation: u64,
        limits: PumpLimits,
        clock: Arc<dyn PumpClock>,
    ) -> Result<Self, PumpLimitsError> {
        Ok(Self {
            shared: Arc::new(OutputPumpShared {
                thread_id,
                generation,
                clock,
                state: Mutex::new(SynchronizedPumpState {
                    state: PumpState::new(limits)?,
                    prepared_event: None,
                    visibility: PaneVisibility::Visible,
                    blocked_producers: 0,
                    draining: false,
                    cancelled: false,
                    worker_running: false,
                    emit_in_progress: false,
                    metrics: RuntimePumpMetrics::default(),
                }),
                wake: Condvar::new(),
                worker: Mutex::new(None),
            }),
        })
    }

    pub fn enqueue(&self, fragment: Vec<u8>) -> Result<(), EnqueueError> {
        let enqueued_at = self.shared.clock.sample();
        let mut fragment = fragment;
        let mut blocked_at = None;
        let mut guard = lock_unpoisoned(&self.shared.state);

        loop {
            if guard.cancelled {
                finish_blocked_enqueue(&mut guard, blocked_at, self.shared.clock.sample().instant);
                return Err(EnqueueError::Cancelled { fragment });
            }

            match guard.state.push_at(fragment, enqueued_at.micros) {
                Ok(()) => {
                    finish_blocked_enqueue(
                        &mut guard,
                        blocked_at,
                        self.shared.clock.sample().instant,
                    );
                    drop(guard);
                    self.shared.wake.notify_all();
                    return Ok(());
                }
                Err(PushError::OversizedFragment {
                    fragment,
                    incoming_bytes,
                    max_pending_bytes,
                }) => {
                    finish_blocked_enqueue(
                        &mut guard,
                        blocked_at,
                        self.shared.clock.sample().instant,
                    );
                    return Err(EnqueueError::OversizedFragment {
                        fragment,
                        incoming_bytes,
                        max_pending_bytes,
                    });
                }
                Err(PushError::WouldBlock {
                    fragment: returned, ..
                }) => {
                    fragment = returned;
                    if blocked_at.is_none() {
                        blocked_at = Some(self.shared.clock.sample().instant);
                        guard.blocked_producers = guard.blocked_producers.saturating_add(1);
                    }
                    guard = wait_unpoisoned(&self.shared.wake, guard);
                }
            }
        }
    }

    pub fn emit_ready<E>(&self, mut emitter: E) -> Result<EmitOutcome, OutputPumpError>
    where
        E: FnMut(&PtyDataBatchEvent) -> Result<(), String>,
    {
        emit_ready_shared(&self.shared, &mut emitter)
    }

    pub fn start_worker<E>(&self, emitter: E) -> Result<(), WorkerStartError>
    where
        E: FnMut(&PtyDataBatchEvent) -> Result<(), String> + Send + 'static,
    {
        let mut worker = lock_unpoisoned(&self.shared.worker);
        if worker.is_some() {
            return Err(WorkerStartError::AlreadyStarted);
        }
        {
            let mut state = lock_unpoisoned(&self.shared.state);
            if state.cancelled {
                return Err(WorkerStartError::Cancelled);
            }
            if state.worker_running {
                return Err(WorkerStartError::AlreadyStarted);
            }
            state.worker_running = true;
        }

        let weak = Arc::downgrade(&self.shared);
        match thread::Builder::new()
            .name("pty-output-pump".to_string())
            .spawn(move || output_worker(weak, emitter))
        {
            Ok(handle) => {
                *worker = Some(handle);
                Ok(())
            }
            Err(error) => {
                lock_unpoisoned(&self.shared.state).worker_running = false;
                self.shared.wake.notify_all();
                Err(WorkerStartError::Spawn(error.to_string()))
            }
        }
    }

    pub fn acknowledge(&self, sequence: u64) -> Result<AckOutcome, AckError> {
        let acknowledged_at = self.shared.clock.sample().instant;
        let mut guard = lock_unpoisoned(&self.shared.state);
        let outcome = guard.state.acknowledge(sequence, acknowledged_at)?;
        let advanced = matches!(outcome, AckOutcome::Advanced { .. });
        drop(guard);
        if advanced {
            self.shared.wake.notify_all();
        }
        Ok(outcome)
    }

    pub fn set_visibility(&self, visibility: PaneVisibility) -> bool {
        let mut guard = lock_unpoisoned(&self.shared.state);
        if guard.visibility == visibility {
            return false;
        }
        guard.visibility = visibility;
        guard.metrics.visibility_transition_count =
            guard.metrics.visibility_transition_count.saturating_add(1);
        drop(guard);
        self.shared.wake.notify_all();
        true
    }

    pub fn request_drain(&self) {
        let mut guard = lock_unpoisoned(&self.shared.state);
        guard.draining = true;
        drop(guard);
        self.shared.wake.notify_all();
    }

    pub fn wait_for_drain(&self) -> DrainOutcome {
        let timeout = lock_unpoisoned(&self.shared.state)
            .state
            .limits()
            .exit_drain_timeout;
        self.wait_for_drain_timeout(timeout)
    }

    pub fn wait_for_drain_timeout(&self, timeout: Duration) -> DrainOutcome {
        let outcome = self.wait_for_drain_timeout_unrecorded(timeout);
        if outcome == DrainOutcome::TimedOut {
            self.record_drain_timeout();
        }
        outcome
    }

    pub(crate) fn wait_for_drain_timeout_unrecorded(&self, timeout: Duration) -> DrainOutcome {
        let started_at = Instant::now();
        let mut guard = lock_unpoisoned(&self.shared.state);

        loop {
            if guard.cancelled {
                return DrainOutcome::Cancelled;
            }
            if guard.state.is_empty() {
                return DrainOutcome::Drained;
            }

            let elapsed = started_at.elapsed();
            if elapsed >= timeout {
                return DrainOutcome::TimedOut;
            }
            guard = wait_timeout_unpoisoned(&self.shared.wake, guard, timeout - elapsed);
        }
    }

    pub(crate) fn record_drain_timeout(&self) {
        let mut guard = lock_unpoisoned(&self.shared.state);
        guard.metrics.drain_timeout_count = guard.metrics.drain_timeout_count.saturating_add(1);
    }

    pub fn cancel(&self) -> bool {
        let mut guard = lock_unpoisoned(&self.shared.state);
        if guard.cancelled {
            return false;
        }
        guard.cancelled = true;
        drop(guard);
        self.shared.wake.notify_all();
        true
    }

    pub fn cancel_and_join(&self) -> thread::Result<()> {
        self.cancel();
        let worker = lock_unpoisoned(&self.shared.worker).take();
        let result = match worker {
            Some(worker) => worker.join(),
            None => Ok(()),
        };
        if result.is_ok() {
            let mut state = lock_unpoisoned(&self.shared.state);
            while state.worker_running {
                state = wait_unpoisoned(&self.shared.wake, state);
            }
        }
        result
    }

    pub(crate) fn wait_for_worker_timeout(&self, timeout: Duration) -> CompletionOutcome {
        let started_at = Instant::now();
        let mut guard = lock_unpoisoned(&self.shared.state);
        loop {
            if !guard.worker_running {
                return CompletionOutcome::Completed;
            }
            let elapsed = started_at.elapsed();
            if elapsed >= timeout {
                return CompletionOutcome::TimedOut;
            }
            guard = wait_timeout_unpoisoned(&self.shared.wake, guard, timeout - elapsed);
        }
    }

    pub(crate) fn join_worker_after_completion(&self) -> thread::Result<()> {
        let worker = lock_unpoisoned(&self.shared.worker).take();
        match worker {
            Some(worker) => worker.join(),
            None => Ok(()),
        }
    }

    /// Release the join handle after bounded cancellation has failed. The
    /// worker observes the cancelled state before processing more batches; if
    /// an external emitter is still blocked, dropping this handle detaches it
    /// without keeping the PTY lifecycle owned forever.
    pub(crate) fn abandon_worker(&self) {
        let _ = lock_unpoisoned(&self.shared.worker).take();
    }

    pub fn snapshot(&self) -> OutputPumpSnapshot {
        let guard = lock_unpoisoned(&self.shared.state);
        let runtime_metrics = &guard.metrics;
        OutputPumpSnapshot {
            thread_id: self.shared.thread_id.clone(),
            pending_bytes: guard.state.pending_bytes(),
            pending_fragments: guard.state.pending_fragments(),
            queued_bytes: guard.state.queued_bytes(),
            queue_depth: guard.state.queue_depth(),
            prepared: guard.state.has_prepared(),
            in_flight_batches: guard.state.in_flight_len(),
            in_flight_bytes: guard.state.in_flight_bytes(),
            last_acked_sequence: guard.state.last_acked_sequence(),
            blocked_producers: guard.blocked_producers,
            visibility: guard.visibility,
            effective_cadence: effective_cadence(&guard),
            draining: guard.draining,
            cancelled: guard.cancelled,
            worker_running: guard.worker_running,
            metrics: OutputPumpMetrics {
                state: guard.state.metrics().clone(),
                blocked_reader_count: runtime_metrics.blocked_reader_count,
                total_blocked_reader_duration: runtime_metrics.total_blocked_reader_duration,
                max_blocked_reader_duration: runtime_metrics.max_blocked_reader_duration,
                emit_failure_count: runtime_metrics.emit_failure_count,
                emit_retry_count: runtime_metrics.emit_retry_count,
                visibility_transition_count: runtime_metrics.visibility_transition_count,
                drain_timeout_count: runtime_metrics.drain_timeout_count,
                worker_error_count: runtime_metrics.worker_error_count,
            },
        }
    }

    pub fn ptr_eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.shared, &other.shared)
    }
}

impl Drop for OutputPump {
    fn drop(&mut self) {
        let strong_count = Arc::strong_count(&self.shared);
        let worker_running = lock_unpoisoned(&self.shared.state).worker_running;
        let last_external_handle = if worker_running {
            strong_count <= 2
        } else {
            strong_count == 1
        };
        if last_external_handle {
            self.cancel();
        }
    }
}

fn finish_blocked_enqueue(
    state: &mut SynchronizedPumpState,
    blocked_at: Option<Instant>,
    finished_at: Instant,
) {
    let Some(blocked_at) = blocked_at else {
        return;
    };
    state.blocked_producers = state.blocked_producers.saturating_sub(1);
    let duration = finished_at
        .checked_duration_since(blocked_at)
        .unwrap_or(Duration::ZERO);
    state.metrics.blocked_reader_count = state.metrics.blocked_reader_count.saturating_add(1);
    state.metrics.total_blocked_reader_duration = state
        .metrics
        .total_blocked_reader_duration
        .checked_add(duration)
        .unwrap_or(Duration::MAX);
    state.metrics.max_blocked_reader_duration =
        state.metrics.max_blocked_reader_duration.max(duration);
}

fn effective_cadence(state: &SynchronizedPumpState) -> Duration {
    match state.visibility {
        PaneVisibility::Visible => state.state.limits().visible_cadence,
        PaneVisibility::Hidden => state.state.limits().hidden_cadence,
    }
}

/// Retrying a failed emission is a different concern from pacing a healthy one,
/// so it does not inherit the visible pane's (now absent) cadence. A hidden pane
/// still waits at least its own cadence, which is the longer of the two.
fn emit_retry_backoff(state: &SynchronizedPumpState) -> Duration {
    state
        .state
        .limits()
        .emit_retry_backoff
        .max(effective_cadence(state))
}

fn synchronized_readiness(state: &SynchronizedPumpState, now: Instant) -> BatchReadiness {
    if let Some(prepared) = &state.prepared_event {
        if prepared.failed_attempts != 0 {
            if let Some(last_attempt_at) = prepared.last_attempt_at {
                let backoff = emit_retry_backoff(state);
                let elapsed = now
                    .checked_duration_since(last_attempt_at)
                    .unwrap_or(Duration::ZERO);
                if elapsed < backoff {
                    return BatchReadiness::WaitingForCadence {
                        remaining: backoff - elapsed,
                    };
                }
            }
        }
    }
    state.state.readiness(now, state.visibility)
}

fn emit_ready_shared<E>(
    shared: &Arc<OutputPumpShared>,
    emitter: &mut E,
) -> Result<EmitOutcome, OutputPumpError>
where
    E: FnMut(&PtyDataBatchEvent) -> Result<(), String>,
{
    let sample = shared.clock.sample();
    let (event, sequence) = {
        let mut guard = lock_unpoisoned(&shared.state);
        if guard.cancelled {
            return Ok(EmitOutcome::Cancelled);
        }
        if guard.emit_in_progress {
            return Ok(EmitOutcome::Busy);
        }
        let readiness = synchronized_readiness(&guard, sample.instant);
        if readiness != BatchReadiness::Ready {
            return Ok(EmitOutcome::NotReady(readiness));
        }

        let visibility = guard.visibility;
        let prepared = guard
            .state
            .prepare_batch(sample.instant, visibility)?
            .expect("ready PTY pump must prepare a batch");
        if guard.prepared_event.is_none() {
            guard.prepared_event = Some(CachedPreparedEvent {
                prepared,
                failed_attempts: 0,
                last_attempt_at: None,
            });
        }

        let is_retry = guard
            .prepared_event
            .as_ref()
            .is_some_and(|prepared| prepared.failed_attempts != 0);
        if is_retry {
            guard.metrics.emit_retry_count = guard.metrics.emit_retry_count.saturating_add(1);
        }
        let prepared_event = guard
            .prepared_event
            .as_mut()
            .expect("prepared state must have a cached event");
        prepared_event.last_attempt_at = Some(sample.instant);
        let prepared = prepared_event.prepared.clone();
        let sequence = prepared.sequence;
        guard.emit_in_progress = true;
        (
            PtyDataBatchEvent {
                thread_id: shared.thread_id.clone(),
                generation: shared.generation,
                sequence,
                bytes: prepared.data.as_ref().to_vec(),
                byte_count: prepared.data.len(),
                enqueued_at_micros: prepared.enqueued_at_micros,
                emitted_at_micros: sample.micros,
                queued_bytes: prepared.queued_bytes,
                queue_depth: prepared.queue_depth,
            },
            sequence,
        )
    };

    let result = emitter(&event);
    let mut guard = lock_unpoisoned(&shared.state);
    let cancelled = guard.cancelled;
    guard.emit_in_progress = false;
    if cancelled {
        guard.prepared_event = None;
        drop(guard);
        shared.wake.notify_all();
        return Ok(EmitOutcome::Cancelled);
    }
    match result {
        Ok(()) => {
            guard.state.commit_prepared(sequence, sample.instant)?;
            guard.prepared_event = None;
            drop(guard);
            shared.wake.notify_all();
            Ok(EmitOutcome::Emitted { sequence })
        }
        Err(error) => {
            guard.metrics.emit_failure_count = guard.metrics.emit_failure_count.saturating_add(1);
            if let Some(prepared) = guard.prepared_event.as_mut() {
                prepared.failed_attempts = prepared.failed_attempts.saturating_add(1);
            }
            drop(guard);
            shared.wake.notify_all();
            Ok(EmitOutcome::Failed { sequence, error })
        }
    }
}

fn output_worker<E>(shared: Weak<OutputPumpShared>, mut emitter: E)
where
    E: FnMut(&PtyDataBatchEvent) -> Result<(), String>,
{
    let _running = WorkerRunningGuard {
        shared: shared.clone(),
    };
    while let Some(shared) = shared.upgrade() {
        let guard = lock_unpoisoned(&shared.state);
        if guard.cancelled {
            return;
        }

        match synchronized_readiness(&guard, shared.clock.sample().instant) {
            BatchReadiness::Ready => {
                drop(guard);
                if emit_ready_shared(&shared, &mut emitter).is_err() {
                    let mut guard = lock_unpoisoned(&shared.state);
                    guard.metrics.worker_error_count =
                        guard.metrics.worker_error_count.saturating_add(1);
                    guard.cancelled = true;
                    drop(guard);
                    shared.wake.notify_all();
                    return;
                }
            }
            BatchReadiness::WaitingForCadence { remaining } => {
                drop(wait_timeout_unpoisoned(&shared.wake, guard, remaining));
            }
            BatchReadiness::Empty | BatchReadiness::InFlightFull => {
                drop(wait_unpoisoned(&shared.wake, guard));
            }
        }
    }
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn wait_unpoisoned<'a, T>(condition: &Condvar, guard: MutexGuard<'a, T>) -> MutexGuard<'a, T> {
    condition
        .wait(guard)
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn wait_timeout_unpoisoned<'a, T>(
    condition: &Condvar,
    guard: MutexGuard<'a, T>,
    timeout: Duration,
) -> MutexGuard<'a, T> {
    match condition.wait_timeout(guard, timeout) {
        Ok((guard, _)) => guard,
        Err(poisoned) => poisoned.into_inner().0,
    }
}

fn validate_limit(
    field: &'static str,
    value: usize,
    hard_maximum: usize,
) -> Result<(), PumpLimitsError> {
    if value == 0 {
        return Err(PumpLimitsError::Zero { field });
    }
    if value > hard_maximum {
        return Err(PumpLimitsError::ExceedsHardMaximum {
            field,
            value,
            maximum: hard_maximum,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests;
