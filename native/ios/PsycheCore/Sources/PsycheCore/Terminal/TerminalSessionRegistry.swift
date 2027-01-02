import Combine
import Foundation

/// Owns every attached terminal, and never more than two of them.
///
/// The cap is the point: a phone cannot afford a live PTY subscription per
/// pane, so showing a third pane detaches one first rather than quietly
/// keeping three streams alive. Everything else here exists to make a
/// reattach cheap — the per-pane sequence cursor outlives a disconnect, so
/// coming back asks the host for the delta instead of the whole scrollback.
@MainActor
public final class TerminalSessionRegistry: ObservableObject {
    /// Two visible panes is the documented ceiling for the workspace.
    public static let maximumAttachedSessions = 2
    public static let defaultOutputLimit = 64 * 1024
    /// Twice the streams a host allows on one connection.
    static let maximumEarlyStreams = 8

    @Published public private(set) var attachedPaneIDs: [String] = []
    @Published public private(set) var focusedPaneID: String?
    @Published public private(set) var outputByPaneID: [String: Data] = [:]
    @Published public private(set) var lastErrorMessage: String?
    @Published public private(set) var sendErrorMessagesByPaneID: [String: String] = [:]

    // A new socket invalidates every stream ID. Only the same pinned host
    // may reuse a pane's output and resume cursor.
    @Published public private(set) var connectionRevision: UInt64 = 0
    private var boundServerID: String?
    private var boundFingerprint: String?
    private var canAttach = true

    private let client: any TerminalControlling
    private let outputLimit: Int

    /// What the workspace shows now, which the sessions follow.
    private var desiredPaneIDs: [String] = []
    /// Panes whose attach failed since they were last asked for.
    private var failedPaneIDs: Set<String> = []
    private var showCount: UInt64 = 0
    private var reconciliation: Task<Void, Never>?
    private var sessions: [String: TerminalSession] = [:]
    private var paneIDByStreamID: [String: String] = [:]
    /// Survives a disconnect on purpose: it is the resume point a reattach
    /// sends as `sinceSequence`.
    private var latestSequenceByPaneID: [String: UInt64] = [:]
    private var attachesInFlight = 0
    /// Frames for streams we cannot name yet. The host answers an attach before
    /// it sends output, but the answer and the output reach us on separate
    /// streams, so the output can get here first. Held only while an attach is
    /// unanswered.
    private(set) var earlyFrames: [TerminalBinaryFrame] = []
    private var frameTask: Task<Void, Never>?
    private var latestSendAttemptByPaneID: [String: UInt64] = [:]
    private var nextSendAttempt: UInt64 = 0
    private var sendErrorRecordsByPaneID: [String: ErrorRecord] = [:]
    private var generalErrorRecord: ErrorRecord?
    private var nextErrorSequence: UInt64 = 0

    public init(
        client: any TerminalControlling,
        outputLimit: Int = TerminalSessionRegistry.defaultOutputLimit
    ) {
        self.client = client
        self.outputLimit = outputLimit
    }

    deinit {
        frameTask?.cancel()
    }

    public var attachedSessionCount: Int { sessions.count }

    public func session(forPane paneID: String) -> TerminalSession? {
        sessions[paneID]
    }

    public func resumeSequence(forPane paneID: String) -> UInt64? {
        latestSequenceByPaneID[paneID]
    }

    public func sendErrorMessage(forPane paneID: String) -> String? {
        sendErrorMessagesByPaneID[paneID]
    }

    func retireConnection() {
        canAttach = false
        stop()
        markDisconnected()
        latestSendAttemptByPaneID.removeAll()
        clearError()
        connectionRevision &+= 1
        // It may be waiting for an answer that will never come. The new
        // revision makes it stop, and the next connection starts its own.
        reconciliation = nil
    }

    func bindConnection(to host: PairedHost) {
        if boundServerID != host.serverID || boundFingerprint != host.certificateFingerprint {
            outputByPaneID.removeAll()
            latestSequenceByPaneID.removeAll()
        }
        boundServerID = host.serverID
        boundFingerprint = host.certificateFingerprint
        canAttach = true
        start()
        connectionRevision &+= 1
        reconciliation = nil
    }

    public func start() {
        frameTask?.cancel()
        frameTask = Task { [weak self] in
            guard let frames = await self?.client.incomingFrames() else { return }
            for await frame in frames {
                guard !Task.isCancelled else { return }
                self?.receive(frame)
            }
        }
    }

    public func stop() {
        frameTask?.cancel()
        frameTask = nil
    }

    /// Attaches exactly the panes asked for, detaching anything else first.
    ///
    /// The work runs in one task of its own, because the workspace cancels its
    /// caller whenever the shown panes change. A cancelled attach would leave a
    /// stream open on the host whose ID we never learn and so cannot detach.
    /// One task also means one request at a time: a call made meanwhile changes
    /// what that task works towards.
    public func show(primary: String?, secondary: String? = nil) async {
        guard canAttach, !Task.isCancelled else { return }
        var desired: [String] = []
        for paneID in [primary, secondary].compactMap({ $0 }) where !desired.contains(paneID) {
            desired.append(paneID)
        }
        // Truncating rather than trusting the caller keeps the cap a property
        // of the registry, not of whoever called it.
        desiredPaneIDs = Array(desired.prefix(Self.maximumAttachedSessions))
        failedPaneIDs.removeAll()
        showCount &+= 1

        // A replaced pane leaves the screen now, even if its detach has to wait
        // for the host to answer something else first.
        let remaining = attachedPaneIDs.filter(desiredPaneIDs.contains)
        if remaining != attachedPaneIDs { attachedPaneIDs = remaining }
        if let focusedPaneID, !remaining.contains(focusedPaneID) { self.focusedPaneID = nil }

        let revision = connectionRevision
        let task = reconciliation ?? Task { await reconcile(for: revision) }
        reconciliation = task
        await task.value
    }

    public func focus(_ paneID: String) {
        guard attachedPaneIDs.contains(paneID) else { return }
        focusedPaneID = paneID
    }

    /// Sends to the pane the caller explicitly captured while it was focused.
    /// Looking up focus inside this async operation would let a later tap
    /// redirect bytes that were meant for the previous pane.
    ///
    /// Reports whether the host took it, so a composer can keep a draft that
    /// never made it out rather than clearing the field on a failed send.
    @discardableResult
    public func send(_ data: Data, toPane paneID: String) async -> Bool {
        let attempt = beginSendAttempt(forPane: paneID)
        guard let session = sessions[paneID] else {
            publishSendError(
                TerminalControlError.notAttached(paneID).localizedDescription,
                forPane: paneID,
                attempt: attempt
            )
            return false
        }
        do {
            try await client.send(data, toStream: session.streamID)
            clearSendError(forPane: paneID, attempt: attempt)
            return true
        } catch {
            publishSendError(error.localizedDescription, forPane: paneID, attempt: attempt)
            return false
        }
    }

    public func resize(paneID: String, columns: Int, rows: Int) async {
        guard let session = sessions[paneID] else { return }
        let revision = connectionRevision
        do {
            try await client.resize(streamID: session.streamID, columns: columns, rows: rows)
        } catch {
            guard revision == connectionRevision else { return }
            publishGeneralError(error.localizedDescription)
        }
    }

    /// The connection is gone, so no stream on it is live any more. The output
    /// and the sequence cursors stay: they are what makes the reattach a delta.
    public func markDisconnected() {
        sessions.removeAll()
        paneIDByStreamID.removeAll()
        earlyFrames.removeAll()
        attachedPaneIDs = []
        focusedPaneID = nil
    }

    public func clearError() {
        generalErrorRecord = nil
        sendErrorRecordsByPaneID.removeAll()
        sendErrorMessagesByPaneID.removeAll()
        refreshLastErrorMessage()
    }

    public func clearSendError(forPane paneID: String) {
        sendErrorRecordsByPaneID.removeValue(forKey: paneID)
        sendErrorMessagesByPaneID.removeValue(forKey: paneID)
        refreshLastErrorMessage()
    }

    // MARK: - Internals

    /// Looks again after every answer, since the panes to show may have changed
    /// while it waited.
    private func reconcile(for revision: UInt64) async {
        while revision == connectionRevision {
            if let replaced = sessions.keys.first(where: { !desiredPaneIDs.contains($0) }) {
                await detach(replaced)
            } else if let missing = desiredPaneIDs.first(where: {
                sessions[$0] == nil && !failedPaneIDs.contains($0)
            }) {
                await attach(missing)
            } else {
                break
            }
        }
        guard revision == connectionRevision else { return }
        reconciliation = nil

        attachedPaneIDs = desiredPaneIDs.filter { sessions[$0] != nil }
        if let focusedPaneID, !attachedPaneIDs.contains(focusedPaneID) {
            self.focusedPaneID = nil
        }
        if focusedPaneID == nil {
            focusedPaneID = attachedPaneIDs.first
        }
    }

    private func attach(_ paneID: String) async {
        let revision = connectionRevision
        let askedAt = showCount
        attachesInFlight += 1
        defer {
            attachesInFlight -= 1
            if attachesInFlight == 0 { earlyFrames.removeAll() }
        }
        do {
            let session = try await client.attach(
                paneID: paneID,
                sinceSequence: latestSequenceByPaneID[paneID]
            )
            guard revision == connectionRevision else { return }
            sessions[paneID] = session
            paneIDByStreamID[session.streamID] = paneID

            if session.replayMode == .replace {
                // The host could not continue from our cursor, so what we hold
                // is not a prefix of what it is about to send. Splicing them
                // would join unrelated output.
                outputByPaneID[paneID] = Data()
                latestSequenceByPaneID[paneID] = 0
            }
            // Deliberately not advancing the cursor to session.latestSequence:
            // the replay frame carrying that sequence has not arrived yet, and
            // seeding the cursor with it would make us drop the replay itself.
            let arrivedEarly = earlyFrames.filter { $0.streamID == session.streamID }
            earlyFrames.removeAll { $0.streamID == session.streamID }
            for frame in arrivedEarly { receive(frame) }
        } catch {
            guard revision == connectionRevision else { return }
            // A pane that left the screen meanwhile is nobody's problem, and
            // one that was asked for again gets another try.
            guard desiredPaneIDs.contains(paneID), askedAt == showCount else { return }
            failedPaneIDs.insert(paneID)
            publishGeneralError(error.localizedDescription)
        }
    }

    private func detach(_ paneID: String) async {
        let revision = connectionRevision
        guard let session = sessions.removeValue(forKey: paneID) else { return }
        paneIDByStreamID.removeValue(forKey: session.streamID)
        attachedPaneIDs.removeAll { $0 == paneID }
        if focusedPaneID == paneID { focusedPaneID = nil }
        do {
            try await client.detach(streamID: session.streamID)
        } catch {
            guard revision == connectionRevision else { return }
            publishGeneralError(error.localizedDescription)
        }
    }

    private func beginSendAttempt(forPane paneID: String) -> UInt64 {
        nextSendAttempt &+= 1
        latestSendAttemptByPaneID[paneID] = nextSendAttempt
        return nextSendAttempt
    }

    private func publishSendError(_ message: String, forPane paneID: String, attempt: UInt64) {
        guard latestSendAttemptByPaneID[paneID] == attempt else { return }
        nextErrorSequence &+= 1
        sendErrorMessagesByPaneID[paneID] = message
        sendErrorRecordsByPaneID[paneID] = ErrorRecord(
            message: message,
            sequence: nextErrorSequence
        )
        refreshLastErrorMessage()
    }

    private func clearSendError(forPane paneID: String, attempt: UInt64) {
        guard latestSendAttemptByPaneID[paneID] == attempt else { return }
        clearSendError(forPane: paneID)
    }

    private func publishGeneralError(_ message: String) {
        nextErrorSequence &+= 1
        generalErrorRecord = ErrorRecord(message: message, sequence: nextErrorSequence)
        refreshLastErrorMessage()
    }

    private func refreshLastErrorMessage() {
        var latest = generalErrorRecord
        for record in sendErrorRecordsByPaneID.values {
            if latest.map({ record.sequence > $0.sequence }) ?? true {
                latest = record
            }
        }
        lastErrorMessage = latest?.message
    }

    private func receive(_ frame: TerminalBinaryFrame) {
        guard let paneID = paneIDByStreamID[frame.streamID] else {
            if attachesInFlight > 0 { holdEarly(frame) }
            return
        }
        // A frame at or behind the cursor is a replay we already applied or a
        // duplicate from a reattach; appending it would double the output.
        guard frame.sequence > (latestSequenceByPaneID[paneID] ?? 0) else { return }

        latestSequenceByPaneID[paneID] = frame.sequence
        var buffer = outputByPaneID[paneID] ?? Data()
        buffer.append(frame.payload)
        if buffer.count > outputLimit {
            buffer.removeFirst(buffer.count - outputLimit)
        }
        outputByPaneID[paneID] = buffer
    }

    /// Keeps the last `outputLimit` bytes of each stream, which is all a pane
    /// shows, so what gets dropped here would have been trimmed anyway. The
    /// limit is per stream: a busy one must not push out another's replay.
    private func holdEarly(_ frame: TerminalBinaryFrame) {
        // A replay is one frame that can be larger than the limit by itself.
        earlyFrames.append(TerminalBinaryFrame(
            streamID: frame.streamID,
            sequence: frame.sequence,
            payload: Data(frame.payload.suffix(outputLimit))
        ))

        // An empty frame still takes up room, so it counts for one byte.
        var held = earlyFrames.reduce(0) {
            $1.streamID == frame.streamID ? $0 + max(1, $1.payload.count) : $0
        }
        while let oldest = earlyFrames.firstIndex(where: { $0.streamID == frame.streamID }),
              held - max(1, earlyFrames[oldest].payload.count) >= outputLimit {
            held -= max(1, earlyFrames.remove(at: oldest).payload.count)
        }

        if Set(earlyFrames.map(\.streamID)).count > Self.maximumEarlyStreams {
            let oldestStreamID = earlyFrames[0].streamID
            earlyFrames.removeAll { $0.streamID == oldestStreamID }
        }
    }
}

private struct ErrorRecord {
    let message: String
    let sequence: UInt64
}
