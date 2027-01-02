import Foundation
import XCTest
@testable import PsycheCore

@MainActor
final class TerminalSessionRegistryTests: XCTestCase {

    // MARK: - The two-session cap

    func testShowingTwoPanesAttachesExactlyTwo() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)

        await registry.show(primary: "%1", secondary: "%2")

        let attached = await client.attachedPaneIDs
        let detached = await client.detachedStreamIDs
        XCTAssertEqual(registry.attachedPaneIDs, ["%1", "%2"])
        XCTAssertEqual(attached, ["%1", "%2"])
        XCTAssertEqual(detached, [])
    }

    func testShowingAThirdPaneDetachesTheOneItReplaces() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")

        await registry.show(primary: "%3", secondary: "%2")

        let detached = await client.detachedStreamIDs
        XCTAssertEqual(Set(registry.attachedPaneIDs), ["%2", "%3"])
        XCTAssertEqual(registry.attachedSessionCount, 2)
        XCTAssertEqual(detached, ["stream-%1"])
    }

    func testAThirdPaneIsNeverAttachedEvenIfAskedFor() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)

        await registry.show(primary: "%1", secondary: "%2")
        await registry.show(primary: "%1", secondary: "%2")

        let attached = await client.attachedPaneIDs
        XCTAssertEqual(registry.attachedSessionCount, 2)
        XCTAssertEqual(
            attached,
            ["%1", "%2"],
            "An already-attached pane must not be attached twice"
        )
    }

    func testDuplicatePaneIDCollapsesToOneSession() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)

        await registry.show(primary: "%1", secondary: "%1")

        let attached = await client.attachedPaneIDs
        XCTAssertEqual(registry.attachedPaneIDs, ["%1"])
        XCTAssertEqual(attached, ["%1"])
    }

    func testShowingNothingDetachesEverything() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")

        await registry.show(primary: nil)

        let detached = await client.detachedStreamIDs
        XCTAssertEqual(registry.attachedPaneIDs, [])
        XCTAssertEqual(registry.attachedSessionCount, 0)
        XCTAssertEqual(Set(detached), ["stream-%1", "stream-%2"])
    }

    // MARK: - Frame routing

    func testFramedOutputRoutesByStream() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1", secondary: "%2")

        await client.emit(streamID: "stream-%2", sequence: 1, text: "ready")
        await client.emit(streamID: "stream-%1", sequence: 1, text: "other")
        await drain(registry) { $0.outputByPaneID["%1"] != nil && $0.outputByPaneID["%2"] != nil }

        XCTAssertEqual(registry.outputByPaneID["%2"], Data("ready".utf8))
        XCTAssertEqual(registry.outputByPaneID["%1"], Data("other".utf8))
    }

    func testFramesForAnUnknownStreamAreDropped() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1")

        await client.emit(streamID: "stream-%9", sequence: 1, text: "not ours")
        await client.emit(streamID: "stream-%1", sequence: 1, text: "ours")
        await drain(registry) { $0.outputByPaneID["%1"] != nil }

        XCTAssertEqual(registry.outputByPaneID["%1"], Data("ours".utf8))
        XCTAssertNil(registry.outputByPaneID["%9"])
    }

    func testOutputAccumulatesInSequenceOrder() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1")

        await client.emit(streamID: "stream-%1", sequence: 1, text: "one ")
        await client.emit(streamID: "stream-%1", sequence: 2, text: "two ")
        await client.emit(streamID: "stream-%1", sequence: 3, text: "three")
        await drain(registry) { ($0.outputByPaneID["%1"]?.count ?? 0) >= 13 }

        XCTAssertEqual(registry.outputByPaneID["%1"], Data("one two three".utf8))
        XCTAssertEqual(registry.resumeSequence(forPane: "%1"), 3)
    }

    func testDuplicateAndStaleFramesAreIgnored() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1")

        await client.emit(streamID: "stream-%1", sequence: 2, text: "live")
        await drain(registry) { $0.outputByPaneID["%1"] != nil }
        await client.emit(streamID: "stream-%1", sequence: 2, text: "duplicate")
        await client.emit(streamID: "stream-%1", sequence: 1, text: "stale")
        await client.emit(streamID: "stream-%1", sequence: 3, text: "!")
        await drain(registry) { ($0.outputByPaneID["%1"]?.count ?? 0) > 4 }

        XCTAssertEqual(registry.outputByPaneID["%1"], Data("live!".utf8))
    }

    func testOutputIsBoundedFromTheFront() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client, outputLimit: 8)
        registry.start()
        await registry.show(primary: "%1")

        await client.emit(streamID: "stream-%1", sequence: 1, text: "aaaaaa")
        await client.emit(streamID: "stream-%1", sequence: 2, text: "bbbbbb")
        await drain(registry) { ($0.outputByPaneID["%1"]?.count ?? 0) == 8 }

        XCTAssertEqual(registry.outputByPaneID["%1"], Data("aabbbbbb".utf8))
    }

    // MARK: - Resume and replay

    func testReattachResumesFromTheSequenceAlreadySeen() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1")
        await client.emit(streamID: "stream-%1", sequence: 5, text: "seen")
        await drain(registry) { $0.outputByPaneID["%1"] != nil }

        await registry.show(primary: nil)
        await registry.show(primary: "%1")

        let resumePoints = await client.resumePoints
        XCTAssertEqual(resumePoints, [nil, 5])
    }

    /// The replay frame carries the sequence the attach reported. Seeding the
    /// cursor from the attach response would drop that very frame.
    func testTheReplayFrameItselfIsNotMistakenForADuplicate() async {
        let client = FakeTerminalClient()
        await client.setLatestSequence(9)
        let registry = TerminalSessionRegistry(client: client)
        registry.start()

        await registry.show(primary: "%1")
        await client.emit(streamID: "stream-%1", sequence: 9, text: "replayed")
        await drain(registry) { $0.outputByPaneID["%1"] != nil }

        XCTAssertEqual(registry.outputByPaneID["%1"], Data("replayed".utf8))
    }

    func testReplaceModeDiscardsWhatCannotBeContinued() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1")
        await client.emit(streamID: "stream-%1", sequence: 4, text: "old scrollback")
        await drain(registry) { $0.outputByPaneID["%1"] != nil }

        await registry.show(primary: nil)
        await client.setReplayMode(.replace)
        await registry.show(primary: "%1")
        await client.emit(streamID: "stream-%1", sequence: 1, text: "fresh")
        await drain(registry) { $0.outputByPaneID["%1"] == Data("fresh".utf8) }

        XCTAssertEqual(
            registry.outputByPaneID["%1"],
            Data("fresh".utf8),
            "A replace must not splice unrelated output onto what we held"
        )
    }

    func testAppendModeKeepsWhatWeAlreadyHold() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1")
        await client.emit(streamID: "stream-%1", sequence: 4, text: "kept ")
        await drain(registry) { $0.outputByPaneID["%1"] != nil }

        await registry.show(primary: nil)
        await registry.show(primary: "%1")
        await client.emit(streamID: "stream-%1", sequence: 5, text: "added")
        await drain(registry) { ($0.outputByPaneID["%1"]?.count ?? 0) > 5 }

        XCTAssertEqual(registry.outputByPaneID["%1"], Data("kept added".utf8))
    }

    // MARK: - Disconnect

    func testDisconnectClearsSessionsButKeepsTheResumeCursor() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1", secondary: "%2")
        await client.emit(streamID: "stream-%1", sequence: 7, text: "before")
        await drain(registry) { $0.outputByPaneID["%1"] != nil }

        registry.markDisconnected()

        XCTAssertEqual(registry.attachedPaneIDs, [])
        XCTAssertEqual(registry.attachedSessionCount, 0)
        XCTAssertNil(registry.focusedPaneID)
        XCTAssertEqual(registry.resumeSequence(forPane: "%1"), 7)
        XCTAssertEqual(registry.outputByPaneID["%1"], Data("before".utf8))
    }

    func testReconnectAfterDisconnectResumesFromTheKeptCursor() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1")
        await client.emit(streamID: "stream-%1", sequence: 7, text: "before")
        await drain(registry) { $0.outputByPaneID["%1"] != nil }
        registry.markDisconnected()

        await registry.show(primary: "%1")

        let resumePoints = await client.resumePoints
        XCTAssertEqual(resumePoints, [nil, 7])
    }

    func testFramesArrivingAfterDisconnectAreDropped() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        await registry.show(primary: "%1")
        registry.markDisconnected()

        await client.emit(streamID: "stream-%1", sequence: 9, text: "orphan")
        await Task.yield()

        XCTAssertNil(registry.outputByPaneID["%1"])
    }

    // MARK: - Output that overtakes the attach answer

    func testOutputArrivingBeforeTheAttachAnswerIsShown() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        await client.emit(streamID: "stream-%2", sequence: 1, text: "early ")
        await client.emit(streamID: "stream-%2", sequence: 2, text: "output")
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        await client.completeAttach(of: "%2")
        await attach.value

        XCTAssertEqual(registry.outputByPaneID["%2"], Data("early output".utf8))
        XCTAssertEqual(registry.resumeSequence(forPane: "%2"), 2)
        XCTAssertTrue(registry.earlyFrames.isEmpty)
    }

    func testAnEarlyReplacementReplaySurvivesTheReset() async {
        let client = FakeTerminalClient()
        await client.setReplayMode(.replace)
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        await client.emit(streamID: "stream-%2", sequence: 5, text: "replay")
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        await client.completeAttach(of: "%2")
        await attach.value

        XCTAssertEqual(registry.outputByPaneID["%2"], Data("replay".utf8))
        XCTAssertEqual(registry.resumeSequence(forPane: "%2"), 5)
    }

    func testEarlyOutputOfAnotherStreamIsNotKeptForALaterAttach() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        await client.emit(streamID: "stream-%9", sequence: 1, text: "not ours")
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        await client.completeAttach(of: "%2")
        await attach.value
        XCTAssertNil(registry.outputByPaneID["%2"])

        await registry.show(primary: "%9")

        XCTAssertEqual(registry.attachedPaneIDs, ["%9"])
        XCTAssertNil(registry.outputByPaneID["%9"])
    }

    func testEarlyOutputIsBoundedAndKeepsTheNewest() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client, outputLimit: 4)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        for sequence in UInt64(1)...20 {
            await client.emit(
                streamID: "stream-%2",
                sequence: sequence,
                text: sequence == 20 ? "last" : "past"
            )
        }
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        XCTAssertEqual(registry.earlyFrames.map(\.sequence), [20])
        await client.completeAttach(of: "%2")
        await attach.value

        XCTAssertEqual(registry.outputByPaneID["%2"], Data("last".utf8))
    }

    /// The host sends a pane's whole scrollback as one frame, which can be
    /// larger than all the output we keep.
    func testALargeEarlyReplaySurvivesASmallLiveFrame() async {
        let client = FakeTerminalClient()
        await client.setReplayMode(.replace)
        let registry = TerminalSessionRegistry(client: client, outputLimit: 8)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        await client.emit(streamID: "stream-%2", sequence: 50, text: "0123456789abcdefghij")
        await client.emit(streamID: "stream-%2", sequence: 51, text: "$ ")
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        await client.completeAttach(of: "%2")
        await attach.value

        XCTAssertEqual(registry.outputByPaneID["%2"], Data("efghij$ ".utf8))
        XCTAssertEqual(registry.resumeSequence(forPane: "%2"), 51)
    }

    func testALargeEarlyReplayContinuesWhatWeAlreadyHold() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client, outputLimit: 8)
        registry.start()
        await registry.show(primary: "%2")
        await client.emit(streamID: "stream-%2", sequence: 3, text: "OLD")
        await drain(registry) { $0.outputByPaneID["%2"] == Data("OLD".utf8) }
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        await client.emit(streamID: "stream-%2", sequence: 3, text: "OLD")
        await client.emit(streamID: "stream-%2", sequence: 50, text: "0123456789abcdefghij")
        await client.emit(streamID: "stream-%2", sequence: 51, text: "$ ")
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        await client.completeAttach(of: "%2")
        await attach.value

        XCTAssertEqual(registry.outputByPaneID["%2"], Data("efghij$ ".utf8))
        XCTAssertEqual(registry.resumeSequence(forPane: "%2"), 51)
    }

    func testABusyStreamDoesNotPushOutAnothersEarlyOutput() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client, outputLimit: 8)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        await client.emit(streamID: "stream-%2", sequence: 1, text: "ours")
        for sequence in UInt64(1)...20 {
            await client.emit(streamID: "abandoned", sequence: sequence, text: "12345678")
        }
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        await client.completeAttach(of: "%2")
        await attach.value

        XCTAssertEqual(registry.outputByPaneID["%2"], Data("ours".utf8))
    }

    func testEarlyOutputIsHeldForALimitedNumberOfStreams() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        for number in 1...20 {
            await client.emit(streamID: "other-\(number)", sequence: 1, text: "x")
        }
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        XCTAssertEqual(registry.earlyFrames.map(\.streamID), (13...20).map { "other-\($0)" })
        await client.completeAttach(of: "%2")
        await attach.value
    }

    func testAFailedAttachDiscardsItsEarlyOutput() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        await client.emit(streamID: "stream-%2", sequence: 1, text: "orphan")
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        XCTAssertEqual(registry.earlyFrames.count, 1)
        await client.setAttachFailure(TerminalControlError.unexpectedResponse)
        await client.completeAttach(of: "%2")
        await attach.value

        XCTAssertNil(registry.outputByPaneID["%2"])
        XCTAssertTrue(registry.earlyFrames.isEmpty)
    }

    func testARetiredConnectionDiscardsEarlyOutput() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        registry.start()
        let attach = await beginHeldAttach(of: "%2", client: client, registry: registry)

        await client.emit(streamID: "stream-%2", sequence: 1, text: "orphan")
        await waitUntilEmittedFramesAreRead(client: client, registry: registry)
        XCTAssertEqual(registry.earlyFrames.count, 1)
        registry.retireConnection()

        XCTAssertTrue(registry.earlyFrames.isEmpty)
        await client.completeAttach(of: "%2")
        await attach.value
        XCTAssertNil(registry.outputByPaneID["%2"])
        XCTAssertEqual(registry.attachedSessionCount, 0)
    }

    // MARK: - Switching while the host is still answering

    func testACancelledAttachIsClosedOnTheHost() async {
        let client = CancellableTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await client.hold("attach %1")
        let first = Task { await registry.show(primary: "%1") }
        await client.waitForRequest("attach %1")

        // What SwiftUI does when the shown pane changes.
        first.cancel()
        let second = Task { await registry.show(primary: "%2") }
        await client.release("attach %1")
        await first.value
        await second.value

        let open = await client.openPaneIDs
        XCTAssertEqual(open, ["%2"])
        XCTAssertEqual(registry.attachedPaneIDs, ["%2"])
        XCTAssertEqual(registry.focusedPaneID, "%2")
        XCTAssertNil(registry.lastErrorMessage, "Switching panes is not an error")
    }

    /// The same switch through the request client the app uses.
    func testACancelledAttachIsDetachedOverTheWire() async throws {
        let transport = FakeTransport()
        try await transport.connect(to: HostEndpoint(
            host: "127.0.0.1",
            port: 4_242,
            certificateFingerprint: String(repeating: "a", count: 64)
        ))
        let requests = ControlRequestClient(transport: transport)
        await requests.beginGeneration(ConnectionGeneration(id: 1))
        let registry = TerminalSessionRegistry(
            client: TerminalControlClient(requests: requests, transport: transport)
        )

        let first = Task { await registry.show(primary: "%1") }
        try await answerAttach(of: "%1", stream: "one", on: transport, requests: requests) {
            first.cancel()
        }
        let second = Task { await registry.show(primary: "%2") }
        guard case .detachPane(let detach) = try await sentRequest(1, on: transport) else {
            return XCTFail("The abandoned stream was not detached")
        }
        XCTAssertEqual(detach.streamID, "one")
        await requests.handle(.ack(ControlAckResponse(requestID: detach.requestID)))
        try await answerAttach(of: "%2", stream: "two", at: 2, on: transport, requests: requests)
        await first.value
        await second.value

        XCTAssertEqual(registry.attachedPaneIDs, ["%2"])
        XCTAssertEqual(registry.session(forPane: "%2")?.streamID, "two")
        XCTAssertNil(registry.lastErrorMessage)
    }

    func testACancelledSwitchStillClosesEveryReplacedPane() async {
        let client = CancellableTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")
        await client.hold("detach %1")
        await client.hold("detach %2")
        let first = Task { await registry.show(primary: "%3") }
        await client.waitForRequest("detach")

        first.cancel()
        await client.release("detach %1")
        await client.release("detach %2")
        await first.value
        await registry.show(primary: "%4")

        let open = await client.openPaneIDs
        XCTAssertEqual(open, ["%4"])
        XCTAssertEqual(registry.attachedPaneIDs, ["%4"])
        XCTAssertNil(registry.lastErrorMessage)
    }

    func testOverlappingCallsLeaveOnlyTheLastPanesAttached() async {
        let client = CancellableTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await client.hold("attach %1")
        let first = Task { await registry.show(primary: "%1") }
        await client.waitForRequest("attach %1")

        let second = Task { await registry.show(primary: "%2", secondary: "%3") }
        for _ in 0..<50 { await Task.yield() }
        await client.release("attach %1")
        await first.value
        await second.value

        let open = await client.openPaneIDs
        let peak = await client.peakOpenStreams
        XCTAssertEqual(open, ["%2", "%3"])
        XCTAssertLessThanOrEqual(peak, TerminalSessionRegistry.maximumAttachedSessions)
        XCTAssertEqual(registry.attachedPaneIDs, ["%2", "%3"])
        XCTAssertEqual(registry.attachedSessionCount, 2)
    }

    func testReplacedPanesLoseFocusBeforeTheHostAnswers() async {
        let client = CancellableTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1")
        await client.hold("attach %2")
        let first = Task { await registry.show(primary: "%1", secondary: "%2") }
        await client.waitForRequest("attach %2")
        XCTAssertEqual(registry.focusedPaneID, "%1")

        let second = Task { await registry.show(primary: "%3") }
        for _ in 0..<50 { await Task.yield() }

        XCTAssertNil(registry.focusedPaneID, "Input must not go to a pane that left the screen")
        XCTAssertEqual(registry.attachedPaneIDs, [])
        await client.release("attach %2")
        await first.value
        await second.value
        XCTAssertEqual(registry.focusedPaneID, "%3")
    }

    func testAFailedAttachIsTriedAgainOnlyWhenAskedAgain() async {
        let client = FakeTerminalClient()
        await client.setAttachFailure(TerminalControlError.unexpectedResponse)
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1")
        var attempts = await client.resumePoints.count
        XCTAssertEqual(attempts, 1)

        await client.setAttachFailure(nil)
        await registry.show(primary: "%1")

        attempts = await client.resumePoints.count
        XCTAssertEqual(attempts, 2)
        XCTAssertEqual(registry.attachedPaneIDs, ["%1"])
    }

    func testAPaneAskedForAgainMeanwhileIsRetriedWhenTheFirstAttachFails() async {
        let client = CancellableTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await client.hold("attach %1")
        let first = Task { await registry.show(primary: "%1") }
        await client.waitForRequest("attach %1")

        // Away and back again, as people do when a pane does not open.
        let away = Task { await registry.show(primary: "%2") }
        for _ in 0..<50 { await Task.yield() }
        let back = Task { await registry.show(primary: "%1") }
        for _ in 0..<50 { await Task.yield() }
        await client.failNext("attach %1")
        await client.release("attach %1")
        await first.value
        await away.value
        await back.value

        let requests = await client.requests
        XCTAssertEqual(requests, ["attach %1", "attach %1"])
        XCTAssertEqual(registry.attachedPaneIDs, ["%1"])
        XCTAssertEqual(registry.focusedPaneID, "%1")
    }

    func testAFailedAttachOfAPaneThatLeftTheScreenIsNotReported() async {
        let client = CancellableTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await client.hold("attach %1")
        let first = Task { await registry.show(primary: "%1") }
        await client.waitForRequest("attach %1")

        let second = Task { await registry.show(primary: "%2") }
        for _ in 0..<50 { await Task.yield() }
        await client.failNext("attach %1")
        await client.release("attach %1")
        await first.value
        await second.value

        XCTAssertEqual(registry.attachedPaneIDs, ["%2"])
        XCTAssertNil(registry.lastErrorMessage)
    }

    func testANewConnectionDoesNotWaitForTheOldOnesAnswer() async {
        let client = CancellableTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await client.hold("attach %1")
        let old = Task { await registry.show(primary: "%1") }
        await client.waitForRequest("attach %1")

        registry.retireConnection()
        registry.bindConnection(to: PairedHost(
            serverID: "server-1",
            serverName: "Mac",
            endpoint: HostEndpoint(
                host: "127.0.0.1",
                port: 4_242,
                certificateFingerprint: String(repeating: "a", count: 64)
            ),
            clientID: "client-1",
            token: nil
        ))
        await registry.show(primary: "%2")
        XCTAssertEqual(registry.attachedPaneIDs, ["%2"])

        await client.release("attach %1")
        await old.value
        XCTAssertEqual(registry.attachedPaneIDs, ["%2"])
        XCTAssertEqual(registry.attachedSessionCount, 1)
    }

    // MARK: - Focus and input

    func testFirstAttachedPaneTakesFocus() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)

        await registry.show(primary: "%1", secondary: "%2")

        XCTAssertEqual(registry.focusedPaneID, "%1")
    }

    func testSendTargetsTheExplicitFocusedPane() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")

        registry.focus("%2")
        await registry.send(Data("ls\r".utf8), toPane: "%2")

        let inputStreamID = await client.lastInputStreamID
        let inputText = await client.lastInputText
        XCTAssertEqual(registry.focusedPaneID, "%2")
        XCTAssertEqual(inputStreamID, "stream-%2")
        XCTAssertEqual(inputText, "ls\r")
    }

    func testExplicitSendTargetDoesNotDriftWithFocus() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")

        registry.focus("%1")
        let accepted = await registry.send(Data("pwd\r".utf8), toPane: "%2")

        let inputStreamID = await client.lastInputStreamID
        XCTAssertTrue(accepted)
        XCTAssertEqual(registry.focusedPaneID, "%1")
        XCTAssertEqual(inputStreamID, "stream-%2")
    }

    func testFocusIgnoresAPaneThatIsNotAttached() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1")

        registry.focus("%9")

        XCTAssertEqual(registry.focusedPaneID, "%1")
    }

    func testDetachingTheFocusedPaneMovesFocusToTheSurvivor() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")
        registry.focus("%2")

        await registry.show(primary: "%1")

        XCTAssertEqual(registry.attachedPaneIDs, ["%1"])
        XCTAssertEqual(registry.focusedPaneID, "%1")
    }

    func testInputToAnUnattachedPaneReportsRatherThanGuessing() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1")

        let accepted = await registry.send(Data("ls\r".utf8), toPane: "%9")

        let inputStreamID = await client.lastInputStreamID
        XCTAssertFalse(accepted)
        XCTAssertNil(inputStreamID)
        XCTAssertNotNil(registry.lastErrorMessage)
    }

    func testResizeTargetsThePanesOwnStream() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")

        await registry.resize(paneID: "%2", columns: 100, rows: 40)

        let resize = await client.lastResize
        XCTAssertEqual(resize?.streamID, "stream-%2")
        XCTAssertEqual(resize?.columns, 100)
        XCTAssertEqual(resize?.rows, 40)
    }

    func testSendReportsWhetherTheHostTookIt() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1")

        let accepted = await registry.send(Data("ok\r".utf8), toPane: "%1")
        XCTAssertTrue(accepted)

        await client.setSendFailure(TerminalControlError.unexpectedResponse)
        let refused = await registry.send(Data("lost\r".utf8), toPane: "%1")

        // A composer clears its draft on true and keeps it on false, so this
        // is the difference between losing what someone typed and not.
        XCTAssertFalse(refused)
        XCTAssertEqual(
            registry.sendErrorMessage(forPane: "%1"),
            TerminalControlError.unexpectedResponse.localizedDescription
        )
    }

    func testNegativeAcknowledgementPublishesPaneScopedErrorAndReturnsFalse() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1")
        await client.setSendFailure(TerminalControlError.inputRejected)

        let accepted = await registry.send(Data("lost\r".utf8), toPane: "%1")

        XCTAssertFalse(accepted)
        XCTAssertEqual(
            registry.sendErrorMessage(forPane: "%1"),
            "The host rejected the terminal input."
        )
    }

    func testConcurrentSuccessForAnotherPaneDoesNotClearTheFailure() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")
        await client.enableControlledSends()

        let failedSend = Task {
            await registry.send(Data("first".utf8), toPane: "%1")
        }
        await client.waitUntilSendStarts(input: "first")
        let successfulSend = Task {
            await registry.send(Data("second".utf8), toPane: "%2")
        }
        await client.waitUntilSendStarts(input: "second")

        await client.completeSend(
            input: "first",
            throwing: TerminalControlError.unexpectedResponse
        )
        let failedAccepted = await failedSend.value
        XCTAssertFalse(failedAccepted)
        let paneOneError = registry.sendErrorMessage(forPane: "%1")

        await client.completeSend(input: "second")
        let successfulAccepted = await successfulSend.value
        XCTAssertTrue(successfulAccepted)

        XCTAssertEqual(registry.sendErrorMessage(forPane: "%1"), paneOneError)
        XCTAssertNil(registry.sendErrorMessage(forPane: "%2"))
        XCTAssertEqual(registry.lastErrorMessage, paneOneError)
    }

    func testOlderSamePaneSuccessCannotClearANewerSendFailure() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1")
        await client.enableControlledSends()

        let olderSend = Task {
            await registry.send(Data("older".utf8), toPane: "%1")
        }
        await client.waitUntilSendStarts(input: "older")
        let newerSend = Task {
            await registry.send(Data("newer".utf8), toPane: "%1")
        }
        await client.waitUntilSendStarts(input: "newer")

        await client.completeSend(
            input: "newer",
            throwing: TerminalControlError.inputRejected
        )
        let newerAccepted = await newerSend.value
        XCTAssertFalse(newerAccepted)
        let newerError = registry.sendErrorMessage(forPane: "%1")

        await client.completeSend(input: "older")
        let olderAccepted = await olderSend.value
        XCTAssertTrue(olderAccepted)

        XCTAssertEqual(registry.sendErrorMessage(forPane: "%1"), newerError)
    }

    func testSendWithNoAttachedTargetReportsFailureRatherThanSuccess() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)

        let accepted = await registry.send(Data("ls\r".utf8), toPane: "%1")

        XCTAssertFalse(accepted)
    }

    func testSuccessfulSendClearsAStaleSendError() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1")
        await client.setSendFailure(TerminalControlError.unexpectedResponse)
        _ = await registry.send(Data("lost".utf8), toPane: "%1")
        XCTAssertNotNil(registry.lastErrorMessage)

        await client.setSendFailure(nil)
        let accepted = await registry.send(Data("ok".utf8), toPane: "%1")

        XCTAssertTrue(accepted)
        XCTAssertNil(registry.sendErrorMessage(forPane: "%1"))
        XCTAssertNil(registry.lastErrorMessage)
    }

    func testDismissingOnePanesSendErrorDoesNotClearAnotherPanesError() async {
        let client = FakeTerminalClient()
        let registry = TerminalSessionRegistry(client: client)
        await registry.show(primary: "%1", secondary: "%2")
        await client.setSendFailure(TerminalControlError.unexpectedResponse)
        _ = await registry.send(Data("one".utf8), toPane: "%1")
        await client.setSendFailure(TerminalControlError.inputRejected)
        _ = await registry.send(Data("two".utf8), toPane: "%2")

        registry.clearSendError(forPane: "%1")

        XCTAssertNil(registry.sendErrorMessage(forPane: "%1"))
        XCTAssertEqual(
            registry.sendErrorMessage(forPane: "%2"),
            TerminalControlError.inputRejected.localizedDescription
        )
    }

    // MARK: - Errors

    func testAFailedAttachIsReportedAndLeavesNoSession() async {
        let client = FakeTerminalClient()
        await client.setAttachFailure(TerminalControlError.unexpectedResponse)
        let registry = TerminalSessionRegistry(client: client)

        await registry.show(primary: "%1")

        XCTAssertEqual(registry.attachedPaneIDs, [])
        XCTAssertEqual(registry.attachedSessionCount, 0)
        XCTAssertNotNil(registry.lastErrorMessage)
    }

    // MARK: - Helpers

    /// Shows `%1`, then starts attaching `paneID` beside it and returns while
    /// the host's answer is still outstanding.
    private func beginHeldAttach(
        of paneID: String,
        client: FakeTerminalClient,
        registry: TerminalSessionRegistry
    ) async -> Task<Void, Never> {
        await registry.show(primary: "%1")
        await client.holdAttach(of: paneID)
        let attach = Task { await registry.show(primary: "%1", secondary: paneID) }
        await client.waitUntilAttachStarts(of: paneID)
        return attach
    }

    private func sentRequest(
        _ index: Int,
        on transport: FakeTransport
    ) async throws -> MobileControlRequest {
        for _ in 0..<5_000 {
            let sent = await transport.sentMessages
            if sent.count > index, case .control(let request) = sent[index] { return request }
            try await Task.sleep(for: .milliseconds(1))
        }
        throw TerminalControlError.unexpectedResponse
    }

    private func answerAttach(
        of paneID: String,
        stream: String,
        at index: Int = 0,
        on transport: FakeTransport,
        requests: ControlRequestClient,
        afterSending: () -> Void = {}
    ) async throws {
        guard case .attachPane(let attach) = try await sentRequest(index, on: transport) else {
            return XCTFail("Expected an attach of \(paneID)")
        }
        XCTAssertEqual(attach.id, paneID)
        afterSending()
        // Long enough for a cancellation to reach the request client.
        try await Task.sleep(for: .milliseconds(20))
        await requests.handle(.attachPane(MobilePaneAttachResult(
            requestID: attach.requestID,
            streamID: stream,
            id: paneID,
            latestSequence: 0,
            hasReplay: false,
            replayMode: .replace
        )))
    }

    /// Frames are read in order, so once `%1` shows this marker the registry
    /// has read everything emitted before it.
    private func waitUntilEmittedFramesAreRead(
        client: FakeTerminalClient,
        registry: TerminalSessionRegistry
    ) async {
        await client.emit(streamID: "stream-%1", sequence: 1, text: "mark")
        await drain(registry) { $0.outputByPaneID["%1"] == Data("mark".utf8) }
    }

    /// The frame reader is its own task, so poll rather than sleep.
    private func drain(
        _ registry: TerminalSessionRegistry,
        until condition: (TerminalSessionRegistry) -> Bool,
        file: StaticString = #filePath,
        line: UInt = #line
    ) async {
        for _ in 0..<2_000 {
            if condition(registry) { return }
            await Task.yield()
        }
        XCTFail("Timed out waiting for the registry to catch up", file: file, line: line)
    }
}

/// Cancels the way `ControlRequestClient` does: a cancelled caller gives up on
/// the answer, or never sends at all, while a stream the host already opened
/// stays open until it is detached.
private actor CancellableTerminalClient: TerminalControlling {
    private(set) var peakOpenStreams = 0
    private var openStreams: [String: String] = [:]
    private(set) var requests: [String] = []
    private var failing: Set<String> = []
    private var held: Set<String> = []
    private var nextStream = 0

    var openPaneIDs: [String] { openStreams.values.sorted() }

    func hold(_ request: String) { held.insert(request) }
    func release(_ request: String) { held.remove(request) }
    func failNext(_ request: String) { failing.insert(request) }

    func waitForRequest(
        _ prefix: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) async {
        for _ in 0..<5_000 {
            if requests.contains(where: { $0.hasPrefix(prefix) }) { return }
            try? await Task.sleep(for: .milliseconds(1))
        }
        XCTFail("The registry never sent \(prefix)", file: file, line: line)
    }

    func attach(paneID: String, sinceSequence: UInt64?) async throws -> TerminalSession {
        try Task.checkCancellation()
        nextStream += 1
        let streamID = "stream-\(nextStream)"
        openStreams[streamID] = paneID
        peakOpenStreams = max(peakOpenStreams, openStreams.count)
        try await answer("attach \(paneID)")
        if failing.remove("attach \(paneID)") != nil {
            openStreams[streamID] = nil
            throw TerminalControlError.unexpectedResponse
        }
        return TerminalSession(
            paneID: paneID,
            streamID: streamID,
            latestSequence: 0,
            hasReplay: false,
            replayMode: .replace
        )
    }

    func detach(streamID: String) async throws {
        try Task.checkCancellation()
        let paneID = openStreams.removeValue(forKey: streamID) ?? "unknown"
        try await answer("detach \(paneID)")
    }

    func send(_ data: Data, toStream streamID: String) async throws {}
    func resize(streamID: String, columns: Int, rows: Int) async throws {}
    func incomingFrames() async -> AsyncStream<TerminalBinaryFrame> {
        AsyncStream { $0.finish() }
    }

    private func answer(_ request: String) async throws {
        requests.append(request)
        while held.contains(request) { try await Task.sleep(for: .milliseconds(1)) }
    }
}

private actor FakeTerminalClient: TerminalControlling {
    private(set) var attachedPaneIDs: [String] = []
    private(set) var detachedStreamIDs: [String] = []
    private(set) var resumePoints: [UInt64?] = []
    private(set) var lastInputStreamID: String?
    private(set) var lastInputText: String?
    private(set) var lastResize: (streamID: String, columns: Int, rows: Int)?

    private var replayMode: TerminalReplayMode = .append
    private var latestSequence: UInt64 = 0
    private var attachFailure: (any Error)?
    private var sendFailure: (any Error)?
    private var heldAttachPaneID: String?
    private var heldAttach: CheckedContinuation<Void, Never>?
    private var heldAttachWaiter: CheckedContinuation<Void, Never>?
    private var controlsSends = false
    private var startedSendInputs: Set<String> = []
    private var sendStartWaiters: [String: [CheckedContinuation<Void, Never>]] = [:]
    private var sendCompletions: [String: CheckedContinuation<Void, any Error>] = [:]

    private let frames: AsyncStream<TerminalBinaryFrame>
    private let continuation: AsyncStream<TerminalBinaryFrame>.Continuation

    init() {
        let stream = AsyncStream<TerminalBinaryFrame>.makeStream()
        frames = stream.stream
        continuation = stream.continuation
    }

    func setReplayMode(_ mode: TerminalReplayMode) { replayMode = mode }
    func setLatestSequence(_ sequence: UInt64) { latestSequence = sequence }
    func setAttachFailure(_ error: (any Error)?) { attachFailure = error }
    func setSendFailure(_ error: (any Error)?) { sendFailure = error }
    func enableControlledSends() { controlsSends = true }

    func attach(paneID: String, sinceSequence: UInt64?) async throws -> TerminalSession {
        resumePoints.append(sinceSequence)
        if heldAttachPaneID == paneID {
            await withCheckedContinuation { continuation in
                heldAttach = continuation
                heldAttachWaiter?.resume()
                heldAttachWaiter = nil
            }
        }
        if let attachFailure { throw attachFailure }
        attachedPaneIDs.append(paneID)
        return TerminalSession(
            paneID: paneID,
            streamID: "stream-\(paneID)",
            latestSequence: latestSequence,
            hasReplay: latestSequence > 0,
            replayMode: replayMode
        )
    }

    func holdAttach(of paneID: String) { heldAttachPaneID = paneID }

    func waitUntilAttachStarts(of paneID: String) async {
        guard heldAttachPaneID == paneID, heldAttach == nil else { return }
        await withCheckedContinuation { heldAttachWaiter = $0 }
    }

    func completeAttach(of paneID: String) {
        guard heldAttachPaneID == paneID else { return }
        heldAttachPaneID = nil
        heldAttach?.resume()
        heldAttach = nil
    }

    func detach(streamID: String) async throws {
        detachedStreamIDs.append(streamID)
    }

    func send(_ data: Data, toStream streamID: String) async throws {
        if controlsSends {
            let input = String(decoding: data, as: UTF8.self)
            startedSendInputs.insert(input)
            sendStartWaiters.removeValue(forKey: input)?.forEach { $0.resume() }
            try await withCheckedThrowingContinuation { continuation in
                sendCompletions[input] = continuation
            }
        }
        if let sendFailure { throw sendFailure }
        lastInputStreamID = streamID
        lastInputText = String(decoding: data, as: UTF8.self)
    }

    func resize(streamID: String, columns: Int, rows: Int) async throws {
        lastResize = (streamID, columns, rows)
    }

    func incomingFrames() async -> AsyncStream<TerminalBinaryFrame> {
        frames
    }

    func waitUntilSendStarts(input: String) async {
        if startedSendInputs.contains(input) { return }
        await withCheckedContinuation { continuation in
            sendStartWaiters[input, default: []].append(continuation)
        }
    }

    func completeSend(input: String, throwing error: (any Error)? = nil) {
        guard let continuation = sendCompletions.removeValue(forKey: input) else {
            return
        }
        if let error {
            continuation.resume(throwing: error)
        } else {
            continuation.resume()
        }
    }

    func emit(streamID: String, sequence: UInt64, text: String) {
        continuation.yield(TerminalBinaryFrame(
            streamID: streamID,
            sequence: sequence,
            payload: Data(text.utf8)
        ))
    }
}
