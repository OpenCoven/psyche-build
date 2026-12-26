export interface PtyDataBatch {
  threadId: string;
  generation?: number;
  sequence: number;
  /** The output, as standard padded base64; `serialize_base64` in pty_transport.rs writes it. */
  bytesBase64: string;
  byteCount: number;
  enqueuedAtMicros?: number;
  emittedAtMicros?: number;
  queuedBytes?: number;
  queueDepth?: number;
}

export interface PtyClientOptions {
  threadId: string;
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
  write(bytes: Uint8Array, callback: () => void): void;
  visible?: boolean;
}

export interface PtyClientController {
  threadId: string;
  prepareForPtyStart(): number;
  restoreAfterFailedPtyStart(startAttemptId?: number): void;
  adoptRunningPty(startAttemptId?: number, nativeGeneration?: number): Promise<boolean>;
  setVisible(visible: boolean): Promise<boolean>;
  currentPtyGeneration?(): number | null;
  markPtyStarted(startAttemptId?: number, nativeGeneration?: number): Promise<boolean>;
  markPtyExited(nativeGeneration?: number): boolean;
  stopPtyDelivery(): void;
  dispose(): void;
}

type QueuedBatch = {
  sequence: number;
  bytes: Uint8Array;
  generation: number;
  nativeGeneration: number | null;
};

type Acknowledgement = {
  lane: DeliveryLane;
  sequence: number;
  generation: number;
  nativeGeneration: number | null;
  inFlight: boolean;
};

type QuarantinedBatch = {
  nativeGeneration: number | null;
  sequence: number;
  bytes: Uint8Array;
};

type StartQuarantine = {
  nextSequence: number;
  batches: QuarantinedBatch[];
};

type WriteGate = object;

type DeliveryLane = {
  generation: number;
  nextSequence: number;
  writingBatch: QueuedBatch | null;
  queuedBatches: QueuedBatch[];
  ackRetryTimer: ReturnType<typeof setTimeout> | null;
  ackRetryAttempt: number;
  closed: boolean;
  routable: boolean;
};

type PtyClientState = PtyClientController & {
  disposed: boolean;
  deliveryStopped: boolean;
  ptyExited: boolean;
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
  write(bytes: Uint8Array, callback: () => void): void;
  delivery: DeliveryLane;
  checkpointDelivery: DeliveryLane | null;
  acknowledgement: Acknowledgement | null;
  writeGate: WriteGate | null;
  startQuarantine: StartQuarantine | null;
  visible: boolean;
  ptyStarted: boolean;
  lastVisibilitySent: boolean | null;
  visibilitySyncQueued: boolean;
  visibilitySyncForce: boolean;
  visibilitySyncPromise: Promise<boolean> | null;
  visibilitySyncRestartScheduled: boolean;
  visibilitySyncRevision: number;
  nextStartAttempt: number;
  pendingStartAttempt: number | null;
  pendingStartPtyStarted: boolean | null;
  pendingStartLastVisibilitySent: boolean | null;
  pendingStartPtyExited: boolean | null;
  nativeGeneration: number | null;
  nativePtyActive: boolean;
  pendingStartNativeGeneration: number | null;
  pendingStartNativePtyActive: boolean | null;
};

const MAX_ACCEPTED_IN_FLIGHT = 2;
const ACK_RETRY_DELAY_MS = 25;
const clients = new Map<string, PtyClientState>();
let activeAckRetryTimers = 0;

const decodedBatches = new WeakMap<object, Uint8Array>();

function decodeBase64(encoded: string): Uint8Array {
  // WebKit has decoded base64 natively since Safari 18.2; older system
  // WebKit on an older macOS goes through atob.
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array })
    .fromBase64;
  if (typeof fromBase64 === 'function') return fromBase64.call(Uint8Array, encoded);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * The batch's output, decoded once per batch object: the status bar reads
 * the same bytes after the client has accepted them. Null when the payload
 * is not a base64 string, so a malformed batch is refused and never written.
 */
export function decodePtyBatchBytes(batch: PtyDataBatch): Uint8Array | null {
  if (typeof batch !== 'object' || batch === null) return null;
  const cached = decodedBatches.get(batch);
  if (cached) return cached;
  if (typeof batch.bytesBase64 !== 'string') return null;
  let decoded: Uint8Array;
  try {
    decoded = decodeBase64(batch.bytesBase64);
  } catch {
    return null;
  }
  const count = Number.isFinite(batch.byteCount) ? Math.max(0, batch.byteCount) : decoded.length;
  const bytes = decoded.subarray(0, count);
  decodedBatches.set(batch, bytes);
  return bytes;
}

function isNativeGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readBatchNativeGeneration(batch: PtyDataBatch): number | null | undefined {
  if (batch.generation === undefined) return null;
  return isNativeGeneration(batch.generation) ? batch.generation : undefined;
}

function visibilityArgs(
  threadId: string,
  visible: boolean,
  nativeGeneration: number | null,
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    threadId,
    thread_id: threadId,
    visible,
  };
  if (nativeGeneration !== null) args.generation = nativeGeneration;
  return args;
}

function acknowledgementArgs(
  threadId: string,
  sequence: number,
  nativeGeneration: number | null,
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    threadId,
    thread_id: threadId,
    sequence,
  };
  if (nativeGeneration !== null) args.generation = nativeGeneration;
  return args;
}

function createDeliveryLane(generation: number): DeliveryLane {
  return {
    generation,
    nextSequence: 1,
    writingBatch: null,
    queuedBatches: [],
    ackRetryTimer: null,
    ackRetryAttempt: 0,
    closed: false,
    routable: true,
  };
}

function retainedPayloadCount(lane: DeliveryLane): number {
  return (lane.writingBatch ? 1 : 0) + lane.queuedBatches.length;
}

function clearStartQuarantine(state: PtyClientState): void {
  state.startQuarantine = null;
}

function takeStartQuarantine(
  state: PtyClientState,
  nativeGeneration?: number,
): QuarantinedBatch[] {
  const batches = state.startQuarantine?.batches ?? [];
  state.startQuarantine = null;
  return nativeGeneration === undefined
    ? batches
    : batches.filter((batch) => batch.nativeGeneration === nativeGeneration);
}

function clearAckRetry(lane: DeliveryLane): void {
  if (lane.ackRetryTimer) {
    try {
      clearTimeout(lane.ackRetryTimer);
      activeAckRetryTimers -= 1;
    } catch {
      return;
    }
    lane.ackRetryTimer = null;
  }
  lane.ackRetryAttempt = 0;
}

function resetVisibilitySyncState(
  state: PtyClientState,
  ptyStarted: boolean,
  lastVisibilitySent: boolean | null,
): void {
  state.ptyStarted = ptyStarted;
  state.lastVisibilitySent = lastVisibilitySent;
  state.visibilitySyncQueued = false;
  state.visibilitySyncForce = false;
  state.visibilitySyncPromise = null;
  state.visibilitySyncRestartScheduled = false;
  state.visibilitySyncRevision += 1;
}

function hasWritingBatch(state: PtyClientState): boolean {
  return state.writeGate != null;
}

function closeDeliveryLane(state: PtyClientState, lane: DeliveryLane): void {
  lane.routable = false;
  lane.closed = true;
  clearAckRetry(lane);
  lane.queuedBatches = [];
  lane.writingBatch = null;
  if (state.acknowledgement?.lane === lane) {
    state.acknowledgement = null;
  }
}

function drainQueuedBatch(state: PtyClientState, lane: DeliveryLane): void {
  if (
    state.disposed ||
    state.deliveryStopped ||
    lane.closed ||
    lane.writingBatch ||
    state.acknowledgement ||
    lane.queuedBatches.length === 0 ||
    hasWritingBatch(state)
  ) {
    return;
  }
  const queued = lane.queuedBatches.shift();
  if (!queued) return;
  startWrite(state, lane, queued);
}

function drainAnyQueuedBatch(state: PtyClientState): void {
  if (
    state.disposed ||
    state.deliveryStopped ||
    state.acknowledgement ||
    hasWritingBatch(state)
  ) {
    return;
  }
  drainQueuedBatch(state, state.delivery);
  if (!hasWritingBatch(state) && state.checkpointDelivery) {
    drainQueuedBatch(state, state.checkpointDelivery);
  }
}

function scheduleAcknowledgementRetry(state: PtyClientState, lane: DeliveryLane): void {
  const acknowledgement = state.acknowledgement;
  if (
    state.disposed ||
    state.deliveryStopped ||
    lane.closed ||
    lane.ackRetryTimer ||
    !acknowledgement ||
    acknowledgement.lane !== lane ||
    acknowledgement.inFlight ||
    (lane === state.checkpointDelivery && state.pendingStartAttempt != null)
  ) {
    return;
  }
  const delay = ACK_RETRY_DELAY_MS * (lane.ackRetryAttempt + 1);
  lane.ackRetryAttempt += 1;
  lane.ackRetryTimer = setTimeout(() => {
    lane.ackRetryTimer = null;
    activeAckRetryTimers -= 1;
    acknowledgeCurrentSequence(state, lane);
  }, delay);
  activeAckRetryTimers += 1;
}

function acknowledgeCurrentSequence(state: PtyClientState, lane: DeliveryLane): void {
  const acknowledgement = state.acknowledgement;
  if (
    state.disposed ||
    state.deliveryStopped ||
    lane.closed ||
    !acknowledgement ||
    acknowledgement.lane !== lane ||
    acknowledgement.inFlight
  ) {
    return;
  }

  const { sequence, generation } = acknowledgement;
  if (generation !== lane.generation) {
    clearAckRetry(lane);
    state.acknowledgement = null;
    drainAnyQueuedBatch(state);
    return;
  }
  if (
    acknowledgement.nativeGeneration !== null &&
    (
      !state.nativePtyActive ||
      state.nativeGeneration !== acknowledgement.nativeGeneration
    )
  ) {
    clearAckRetry(lane);
    state.acknowledgement = null;
    drainAnyQueuedBatch(state);
    return;
  }

  acknowledgement.inFlight = true;
  void state
    .invoke(
      'pty_ack',
      acknowledgementArgs(state.threadId, sequence, acknowledgement.nativeGeneration),
    )
    .then(() => {
      if (
        state.disposed ||
        state.deliveryStopped ||
        lane.closed ||
        state.acknowledgement !== acknowledgement
      ) {
        return;
      }
      acknowledgement.inFlight = false;
      clearAckRetry(lane);
      state.acknowledgement = null;
      drainAnyQueuedBatch(state);
    })
    .catch(() => {
      if (
        state.disposed ||
        state.deliveryStopped ||
        lane.closed ||
        state.acknowledgement !== acknowledgement
      ) {
        return;
      }

      acknowledgement.inFlight = false;
      if (lane === state.checkpointDelivery && state.pendingStartAttempt != null) {
        return;
      }

      scheduleAcknowledgementRetry(state, lane);
    });
}

function completeWritingBatch(
  state: PtyClientState,
  lane: DeliveryLane,
  sequence: number,
  generation: number,
  nativeGeneration: number | null,
  writeGate: WriteGate,
): void {
  if (state.writeGate !== writeGate) return;
  state.writeGate = null;
  if (state.disposed) return;
  if (
    !lane.writingBatch ||
    lane.writingBatch.sequence !== sequence ||
    lane.writingBatch.generation !== generation ||
    lane.writingBatch.nativeGeneration !== nativeGeneration
  ) {
    drainAnyQueuedBatch(state);
    return;
  }

  lane.writingBatch = null;
  clearAckRetry(lane);
  if (state.deliveryStopped || lane.closed || generation !== lane.generation) {
    drainAnyQueuedBatch(state);
    return;
  }

  state.acknowledgement = {
    lane,
    sequence,
    generation,
    nativeGeneration,
    inFlight: false,
  };
  if (lane === state.checkpointDelivery && state.pendingStartAttempt != null) {
    drainAnyQueuedBatch(state);
    return;
  }
  acknowledgeCurrentSequence(state, lane);
}

function clearAllQueuedBatches(state: PtyClientState): void {
  state.delivery.queuedBatches = [];
  if (state.checkpointDelivery) state.checkpointDelivery.queuedBatches = [];
  clearStartQuarantine(state);
}

function startWrite(state: PtyClientState, lane: DeliveryLane, batch: QueuedBatch): boolean {
  if (state.writeGate || state.acknowledgement) return false;
  lane.writingBatch = batch;
  const writeGate: WriteGate = {};
  const { sequence, generation, nativeGeneration } = batch;
  state.writeGate = writeGate;
  try {
    state.write(batch.bytes, () => {
      completeWritingBatch(
        state,
        lane,
        sequence,
        generation,
        nativeGeneration,
        writeGate,
      );
    });
    return true;
  } catch {
    if (state.writeGate === writeGate) state.writeGate = null;
    clearAckRetry(lane);
    lane.writingBatch = null;
    state.deliveryStopped = true;
    clearAllQueuedBatches(state);
    return false;
  }
}

function acceptBatchForLane(
  state: PtyClientState,
  lane: DeliveryLane,
  batch: QuarantinedBatch,
): boolean {
  if (
    state.disposed ||
    state.deliveryStopped ||
    lane.closed ||
    !lane.routable ||
    batch.sequence !== lane.nextSequence ||
    retainedPayloadCount(lane) >= MAX_ACCEPTED_IN_FLIGHT
  ) {
    return false;
  }

  const queued: QueuedBatch = {
    ...batch,
    generation: lane.generation,
    nativeGeneration: batch.nativeGeneration,
  };
  const reservedNextSequence = batch.sequence + 1;
  lane.nextSequence = reservedNextSequence;

  let accepted = false;
  if (lane.writingBatch || state.acknowledgement || hasWritingBatch(state)) {
    lane.queuedBatches.push(queued);
    accepted = true;
  } else {
    accepted = startWrite(state, lane, queued);
  }

  if (accepted) return true;
  if (lane.nextSequence === reservedNextSequence) {
    lane.nextSequence = batch.sequence;
  }
  return false;
}

function quarantinePendingStartBatch(
  state: PtyClientState,
  batch: PtyDataBatch,
  nativeGeneration: number | null,
  bytes: Uint8Array,
): boolean | null {
  const checkpoint = state.checkpointDelivery;
  if (
    state.pendingStartAttempt == null ||
    !checkpoint
  ) {
    return null;
  }

  let quarantine = state.startQuarantine;
  // An attach retry shares the pending start but gets a new, increasing
  // native generation. Only its first sequence can supersede buffered output.
  // Keep the same two-payload budget and wait for native confirmation to write.
  const firstGeneration = quarantine?.batches[0]?.nativeGeneration;
  if (nativeGeneration !== null && firstGeneration != null) {
    if (nativeGeneration < firstGeneration) return false;
    if (nativeGeneration > firstGeneration && batch.sequence === state.delivery.nextSequence) {
      quarantine = null;
    }
  }
  if (!quarantine) {
    if (
      batch.sequence !== state.delivery.nextSequence ||
      (nativeGeneration === null && batch.sequence !== checkpoint.nextSequence)
    ) {
      return null;
    }
    quarantine = {
      nextSequence: batch.sequence,
      batches: [],
    };
    state.startQuarantine = quarantine;
  }

  if (batch.sequence !== quarantine.nextSequence) return false;
  if (quarantine.batches.length >= MAX_ACCEPTED_IN_FLIGHT) return false;
  // Each possible generation shares one native two-payload retention budget
  // across its active write, bounded lane queue, and start quarantine.
  if (
    retainedPayloadCount(state.delivery) + quarantine.batches.length >=
      MAX_ACCEPTED_IN_FLIGHT ||
    retainedPayloadCount(checkpoint) + quarantine.batches.length >=
      MAX_ACCEPTED_IN_FLIGHT
  ) {
    return false;
  }

  quarantine.batches.push({
    nativeGeneration,
    sequence: batch.sequence,
    bytes,
  });
  quarantine.nextSequence += 1;
  return true;
}

function feedQuarantinedBatches(
  state: PtyClientState,
  lane: DeliveryLane,
  batches: QuarantinedBatch[],
): void {
  for (const batch of batches) {
    if (!acceptBatchForLane(state, lane, batch)) return;
  }
}

async function syncVisibility(
  state: PtyClientState,
  force: boolean,
  visible: boolean,
  revision: number,
): Promise<boolean> {
  if (state.disposed || !state.ptyStarted) return false;
  if (!force && state.lastVisibilitySent === visible) return false;
  const nativeGeneration = state.nativePtyActive ? state.nativeGeneration : null;
  await state.invoke(
    'pty_set_visibility',
    visibilityArgs(state.threadId, visible, nativeGeneration),
  );
  if (
    state.disposed ||
    state.visibilitySyncRevision !== revision ||
    !state.ptyStarted ||
    (nativeGeneration !== null &&
      (!state.nativePtyActive || state.nativeGeneration !== nativeGeneration))
  ) return false;
  state.lastVisibilitySent = visible;
  return true;
}

function requestVisibilitySync(state: PtyClientState, force: boolean): Promise<boolean> {
  if (state.disposed) return Promise.resolve(false);
  state.visibilitySyncQueued = true;
  state.visibilitySyncForce ||= force;
  if (state.visibilitySyncPromise) return state.visibilitySyncPromise;

  const revision = state.visibilitySyncRevision;
  const promise = (async () => {
    let synced = false;
    while (state.visibilitySyncQueued) {
      const nextForce = state.visibilitySyncForce;
      const nextVisible = state.visible;
      state.visibilitySyncQueued = false;
      state.visibilitySyncForce = false;
      try {
        synced = (await syncVisibility(state, nextForce, nextVisible, revision)) || synced;
      } catch (error) {
        if (state.visibilitySyncRevision === revision && state.visibilitySyncQueued) {
          state.visibilitySyncRestartScheduled = true;
        }
        throw error;
      }
      if (state.visibilitySyncRevision !== revision) break;
    }
    return synced;
  })().finally(() => {
    if (state.visibilitySyncPromise === promise) {
      state.visibilitySyncPromise = null;
    }
    if (state.visibilitySyncRestartScheduled) {
      state.visibilitySyncRestartScheduled = false;
      if (!state.disposed && state.visibilitySyncQueued && !state.visibilitySyncPromise) {
        void requestVisibilitySync(state, false).catch(() => {});
      }
    }
  });

  state.visibilitySyncPromise = promise;
  return promise;
}

type RestoredPtyStart = {
  quarantine: QuarantinedBatch[];
  ptyExited: boolean;
};

function takeRestorableQuarantine(state: PtyClientState): QuarantinedBatch[] {
  const priorGeneration = state.pendingStartNativeGeneration;
  const priorWasActive = state.pendingStartNativePtyActive === true;
  const batches = takeStartQuarantine(state);
  if (priorGeneration === null) {
    return batches.filter((batch) => batch.nativeGeneration === null);
  }
  return batches.filter(
    (batch) =>
      batch.nativeGeneration === null ||
      (priorWasActive && batch.nativeGeneration === priorGeneration),
  );
}

function restorePreparedPtyStart(
  state: PtyClientState,
  startAttemptId?: number,
): RestoredPtyStart | null {
  if (state.pendingStartAttempt == null) return null;
  if (startAttemptId != null && startAttemptId !== state.pendingStartAttempt) return null;
  const quarantine = takeRestorableQuarantine(state);
  const ptyExited = Boolean(state.pendingStartPtyExited);
  closeDeliveryLane(state, state.delivery);
  if (state.checkpointDelivery) {
    state.delivery = state.checkpointDelivery;
  }
  state.checkpointDelivery = null;

  resetVisibilitySyncState(
    state,
    Boolean(state.pendingStartPtyStarted),
    state.pendingStartLastVisibilitySent ?? null,
  );
  state.nativeGeneration = state.pendingStartNativeGeneration;
  state.nativePtyActive = Boolean(state.pendingStartNativePtyActive);
  state.ptyExited = ptyExited;
  state.deliveryStopped = ptyExited;
  state.pendingStartAttempt = null;
  state.pendingStartPtyStarted = null;
  state.pendingStartLastVisibilitySent = null;
  state.pendingStartPtyExited = null;
  state.pendingStartNativeGeneration = null;
  state.pendingStartNativePtyActive = null;
  return { quarantine, ptyExited };
}

function resumeDelivery(
  state: PtyClientState,
  quarantine: QuarantinedBatch[],
): void {
  if (state.deliveryStopped || state.delivery.closed) return;
  feedQuarantinedBatches(state, state.delivery, quarantine);
  if (state.acknowledgement?.lane === state.delivery) {
    acknowledgeCurrentSequence(state, state.delivery);
  } else {
    drainAnyQueuedBatch(state);
  }
}

function commitPreparedPtyStart(
  state: PtyClientState,
  startAttemptId?: number,
  nativeGeneration?: number,
): QuarantinedBatch[] | null {
  if (state.pendingStartAttempt == null) {
    if (startAttemptId != null) return null;
    if (
      nativeGeneration !== undefined &&
      (!isNativeGeneration(nativeGeneration) ||
        (state.nativeGeneration !== null && nativeGeneration < state.nativeGeneration))
    ) {
      return null;
    }
    if (nativeGeneration !== undefined) state.nativeGeneration = nativeGeneration;
    state.nativePtyActive = true;
    return [];
  }
  if (startAttemptId != null && startAttemptId !== state.pendingStartAttempt) return null;
  if (
    nativeGeneration !== undefined &&
    (!isNativeGeneration(nativeGeneration) ||
      (state.nativeGeneration !== null && nativeGeneration < state.nativeGeneration))
  ) {
    return null;
  }

  const quarantine = takeStartQuarantine(state, nativeGeneration);
  if (state.checkpointDelivery) {
    closeDeliveryLane(state, state.checkpointDelivery);
    state.checkpointDelivery = null;
  }
  if (nativeGeneration !== undefined) state.nativeGeneration = nativeGeneration;
  state.nativePtyActive = true;
  state.pendingStartAttempt = null;
  state.pendingStartPtyStarted = null;
  state.pendingStartLastVisibilitySent = null;
  state.pendingStartPtyExited = null;
  state.pendingStartNativeGeneration = null;
  state.pendingStartNativePtyActive = null;
  return quarantine;
}

function markPtyExitedState(state: PtyClientState, nativeGeneration?: number): boolean {
  if (nativeGeneration !== undefined) {
    if (!isNativeGeneration(nativeGeneration)) return false;
    if (state.nativeGeneration !== null) {
      if (nativeGeneration < state.nativeGeneration) return false;
      if (nativeGeneration === state.nativeGeneration && !state.nativePtyActive) return false;
    }
    if (state.pendingStartAttempt == null &&
        state.nativeGeneration !== null &&
        nativeGeneration > state.nativeGeneration) {
      return false;
    }
  }
  if (nativeGeneration !== undefined) state.nativeGeneration = nativeGeneration;
  state.nativePtyActive = false;
  state.deliveryStopped = true;
  state.ptyExited = true;
  clearStartQuarantine(state);
  const nextGeneration =
    Math.max(
      state.delivery.generation,
      state.checkpointDelivery?.generation ?? state.delivery.generation,
    ) + 1;
  closeDeliveryLane(state, state.delivery);
  if (state.checkpointDelivery) {
    closeDeliveryLane(state, state.checkpointDelivery);
    state.checkpointDelivery = null;
  }
  state.delivery = createDeliveryLane(nextGeneration);
  closeDeliveryLane(state, state.delivery);
  state.pendingStartAttempt = null;
  state.pendingStartPtyStarted = null;
  state.pendingStartLastVisibilitySent = null;
  state.pendingStartPtyExited = null;
  state.pendingStartNativeGeneration = null;
  state.pendingStartNativePtyActive = null;
  resetVisibilitySyncState(state, false, null);
  return true;
}

type NativeBatchDisposition = 'legacy' | 'active' | 'pending' | 'stale';

function nativeBatchDisposition(
  state: PtyClientState,
  batch: PtyDataBatch,
): NativeBatchDisposition {
  const nativeGeneration = readBatchNativeGeneration(batch);
  if (nativeGeneration === undefined) return 'stale';
  if (nativeGeneration === null) {
    return state.nativeGeneration === null ? 'legacy' : 'stale';
  }

  if (state.nativeGeneration !== null && nativeGeneration <= state.nativeGeneration) {
    return state.nativePtyActive && nativeGeneration === state.nativeGeneration
      ? 'active'
      : 'stale';
  }
  return state.pendingStartAttempt == null ? 'stale' : 'pending';
}

function createClientState(options: PtyClientOptions): PtyClientState {
  const state: PtyClientState = {
    threadId: options.threadId,
    disposed: false,
    deliveryStopped: false,
    ptyExited: false,
    invoke: options.invoke,
    write: options.write,
    delivery: createDeliveryLane(0),
    checkpointDelivery: null,
    acknowledgement: null,
    writeGate: null,
    startQuarantine: null,
    visible: options.visible !== false,
    ptyStarted: false,
    lastVisibilitySent: null,
    visibilitySyncQueued: false,
    visibilitySyncForce: false,
    visibilitySyncPromise: null,
    visibilitySyncRestartScheduled: false,
    visibilitySyncRevision: 0,
    nextStartAttempt: 0,
    pendingStartAttempt: null,
    pendingStartPtyStarted: null,
    pendingStartLastVisibilitySent: null,
    pendingStartPtyExited: null,
    nativeGeneration: null,
    nativePtyActive: false,
    pendingStartNativeGeneration: null,
    pendingStartNativePtyActive: null,
    prepareForPtyStart() {
      clearStartQuarantine(state);
      state.nextStartAttempt += 1;
      state.pendingStartAttempt = state.nextStartAttempt;
      state.pendingStartPtyStarted = state.ptyStarted;
      state.pendingStartLastVisibilitySent = state.lastVisibilitySent;
      state.pendingStartPtyExited = state.ptyExited;
      state.pendingStartNativeGeneration = state.nativeGeneration;
      state.pendingStartNativePtyActive = state.nativePtyActive;
      if (state.checkpointDelivery) closeDeliveryLane(state, state.checkpointDelivery);
      state.checkpointDelivery = state.delivery;
      clearAckRetry(state.checkpointDelivery);
      state.delivery = createDeliveryLane(state.checkpointDelivery.generation + 1);
      state.deliveryStopped = false;
      resetVisibilitySyncState(state, false, null);
      return state.pendingStartAttempt;
    },
    restoreAfterFailedPtyStart(startAttemptId) {
      const restored = restorePreparedPtyStart(state, startAttemptId);
      if (!restored || restored.ptyExited) return;
      resumeDelivery(state, restored.quarantine);
    },
    async adoptRunningPty(startAttemptId, nativeGeneration) {
      if (state.disposed) return false;
      if (
        nativeGeneration !== undefined &&
        (!isNativeGeneration(nativeGeneration) ||
          (state.nativeGeneration !== null && nativeGeneration < state.nativeGeneration))
      ) {
        return false;
      }
      const restored = restorePreparedPtyStart(state, startAttemptId);
      if (!restored) return false;
      if (nativeGeneration !== undefined) state.nativeGeneration = nativeGeneration;
      state.nativePtyActive = true;
      state.deliveryStopped = false;
      state.ptyExited = false;
      state.delivery.closed = false;
      state.delivery.routable = true;
      state.ptyStarted = true;
      resumeDelivery(state, restored.quarantine);
      return requestVisibilitySync(state, true);
    },
    async setVisible(visible: boolean) {
      if (state.disposed) return false;
      state.visible = visible;
      return requestVisibilitySync(state, false);
    },
    currentPtyGeneration() {
      return state.nativePtyActive ? state.nativeGeneration : null;
    },
    async markPtyStarted(startAttemptId, nativeGeneration) {
      if (state.disposed) return false;
      const quarantine = commitPreparedPtyStart(state, startAttemptId, nativeGeneration);
      if (!quarantine) return false;
      state.deliveryStopped = false;
      state.ptyExited = false;
      state.ptyStarted = true;
      feedQuarantinedBatches(state, state.delivery, quarantine);
      drainAnyQueuedBatch(state);
      return requestVisibilitySync(state, true);
    },
    markPtyExited(nativeGeneration) {
      if (state.disposed) return false;
      // New output can arrive before the attach response identifies its client.
      // An older exit must not discard that output or cancel the newer attach.
      const bufferedGeneration = state.startQuarantine?.batches[0]?.nativeGeneration;
      if (bufferedGeneration != null &&
          (nativeGeneration === undefined || nativeGeneration < bufferedGeneration)) return false;
      return markPtyExitedState(state, nativeGeneration);
    },
    stopPtyDelivery() {
      if (state.disposed) return;
      markPtyExitedState(state);
    },
    dispose() {
      state.disposed = true;
      state.deliveryStopped = true;
      clearStartQuarantine(state);
      closeDeliveryLane(state, state.delivery);
      if (state.checkpointDelivery) {
        closeDeliveryLane(state, state.checkpointDelivery);
      }
      if (clients.get(state.threadId) === state) clients.delete(state.threadId);
    },
  };
  return state;
}

export function createPtyClient(options: PtyClientOptions): PtyClientController {
  clients.get(options.threadId)?.dispose();
  const state = createClientState(options);
  clients.set(options.threadId, state);
  return state;
}

export function snapshotPtyClientResources(): { ptyClients: number; timers: number } {
  return {
    ptyClients: clients.size,
    timers: activeAckRetryTimers,
  };
}

export function routePtyBatch(batch: PtyDataBatch): boolean {
  const state = clients.get(batch.threadId);
  if (!state || state.disposed || state.deliveryStopped) return false;

  const nativeGeneration = readBatchNativeGeneration(batch);
  const disposition = nativeBatchDisposition(state, batch);
  if (disposition === 'stale' || nativeGeneration === undefined) return false;
  const bytes = decodePtyBatchBytes(batch);
  if (!bytes) {
    // Without this batch the pane can take no later one, so say why it stopped.
    console.warn(`terminal output batch ${batch.sequence} for ${batch.threadId} could not be decoded`);
    return false;
  }

  if (disposition === 'pending') {
    const quarantined = quarantinePendingStartBatch(
      state,
      batch,
      nativeGeneration,
      bytes,
    );
    return quarantined ?? false;
  }

  if (disposition === 'active' && state.pendingStartAttempt != null) {
    const checkpoint = state.checkpointDelivery;
    if (
      !checkpoint ||
      !checkpoint.routable ||
      batch.sequence !== checkpoint.nextSequence
    ) {
      return false;
    }
    return acceptBatchForLane(state, checkpoint, {
      nativeGeneration,
      sequence: batch.sequence,
      bytes,
    });
  }

  if (disposition === 'legacy') {
    const quarantined = quarantinePendingStartBatch(state, batch, null, bytes);
    if (quarantined != null) return quarantined;
  }

  const targetLane =
    batch.sequence === state.delivery.nextSequence
      ? state.delivery
      : state.checkpointDelivery &&
          state.checkpointDelivery.routable &&
          batch.sequence === state.checkpointDelivery.nextSequence
        ? state.checkpointDelivery
        : null;
  if (!targetLane) return false;
  return acceptBatchForLane(state, targetLane, {
    nativeGeneration,
    sequence: batch.sequence,
    bytes,
  });
}

export function disposePtyClient(threadId: string): boolean {
  const state = clients.get(threadId);
  if (!state) return false;
  state.dispose();
  return true;
}
