import Combine
import Foundation
@testable import PsycheCore
import XCTest
@testable import Psyche_Build

@MainActor
final class AppModelTests: XCTestCase {
    func testProductionModelObservesCacheFailureWithoutWorkspaceEmission() async throws {
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try Data("private draft must not appear in an error".utf8).write(
            to: directory.appendingPathComponent(WorkspaceCache.defaultFileName)
        )
        let hosts = PairedHostStore(secureStore: InMemorySecureStore())
        try await hosts.save(makeHost(
            serverID: "server-a", serverName: "Host A", host: "a.local",
            fingerprint: String(repeating: "a", count: 64)
        ))
        let composition = MobileAppComposition(
            transport: FakeTransport(), pairedHostStore: hosts,
            workspaceCache: WorkspaceCache(baseDirectoryURL: directory)
        )
        let model = AppModel(productionComposition: composition)
        var notifications = 0
        let observation = model.objectWillChange.sink { notifications += 1 }
        await composition.restorePersistedWorkspaceIfAvailable()
        XCTAssertNotNil(composition.workspaceCacheError)
        XCTAssertGreaterThan(notifications, 0, "Settings must observe cache-only failures")
        XCTAssertNil(model.workspaceStore.workspace)
        XCTAssertEqual(model.workspaceCacheError, composition.workspaceCacheError)
        XCTAssertFalse(model.workspaceCacheError?.contains("private draft") ?? true)
        withExtendedLifetime(observation) {}
    }

    func testAuthoritativeSnapshotRecoversSavingAndDismissalKeepsPreservedData() async throws {
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let original = Data("preserve draft bytes".utf8)
        try original.write(to: directory.appendingPathComponent(WorkspaceCache.defaultFileName))
        let hosts = PairedHostStore(secureStore: InMemorySecureStore())
        let host = makeHost(
            serverID: "server-a", serverName: "Host A", host: "a.local",
            fingerprint: String(repeating: "a", count: 64)
        )
        try await hosts.save(host)
        let transport = FakeTransport()
        let cache = WorkspaceCache(baseDirectoryURL: directory)
        let composition = MobileAppComposition(
            transport: transport, pairedHostStore: hosts, workspaceCache: cache
        )
        let model = AppModel(productionComposition: composition)
        let start = Task { await model.start() }
        try await waitForHello(on: transport)
        XCTAssertNotNil(model.workspaceCacheError)
        await transport.emit(.legacy(.welcome(makeWelcome(for: host))))
        await start.value
        let requestID = try await waitForSnapshotRequest(on: transport)
        await transport.emit(.control(.workspaceSnapshot(MobileWorkspaceSnapshotResult(
            requestID: requestID, sequence: 1, workspace: try makeWorkspace(revision: 4)
        ))))
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(3))
        while (model.workspaceCacheRecoveryNotice == nil || model.workspaceCacheError != nil),
              clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertNil(model.workspaceCacheError)
        XCTAssertEqual(model.workspaceCacheRecoveryNotice, WorkspaceCache.recoveryNotice)
        let restored = try await cache.cachedState(forServerID: host.serverID)
        XCTAssertEqual(restored?.workspace.revision, 4)
        model.dismissWorkspaceCacheRecoveryNotice()
        await model.retryWorkspaceCachePersistence()
        XCTAssertNil(model.workspaceCacheRecoveryNotice)
        let preserved = try await cache.hasPreservedRecoveryRecords()
        XCTAssertTrue(preserved)
        XCTAssertEqual(try Data(contentsOf: directory.appendingPathComponent(
            "\(WorkspaceCache.defaultFileName).quarantine-0"
        )), original)
        await composition.connectionManager.disconnect()
    }

    func testFixtureRootComposesNoConnectionGraph() {
        let model = AppModel(fixture: WorkspaceFixtures.multiproject)

        // The absence of the graph is the guarantee that a UI fixture cannot
        // reach the network or the keychain — there is nothing there to reach
        // with.
        XCTAssertNil(model.composition)
        XCTAssertTrue(model.isFixture)
        XCTAssertEqual(model.fixtureName, WorkspaceFixtures.multiproject)
    }

    func testFixtureRootStartsWithWorkspaceStateAlreadyApplied() {
        let model = AppModel(fixture: WorkspaceFixtures.multiproject)

        XCTAssertNotNil(model.workspaceStore.workspace)
        XCTAssertEqual(model.workspaceStore.nowSections.map(\.kind), [.needsYou, .running, .recent])
        XCTAssertEqual(model.hostName, AppModel.fixtureHostName)
    }

    func testFixtureRootConnectsRemoteActionStoreToFixtureControls() async throws {
        let model = AppModel(fixture: WorkspaceFixtures.multiproject)
        let workspace = try XCTUnwrap(model.workspaceStore.workspace)

        await model.remoteActionStore.start(action: .rename, onPane: "web-home", in: workspace)

        XCTAssertEqual(
            model.remoteActionStore.presentation?.message,
            "Rename homepage polish. Leave blank to keep the current name."
        )
    }

    func testFixtureStartIsANoOpRatherThanAConnectionAttempt() async {
        let model = AppModel(fixture: WorkspaceFixtures.multiproject)

        await model.start()

        XCTAssertNil(model.composition)
        XCTAssertNil(model.connectionError)
        XCTAssertEqual(model.hostName, AppModel.fixtureHostName)
    }

    func testProductionRootComposesOneSharedGraph() {
        let model = AppModel()
        let composition = model.composition

        XCTAssertNotNil(composition)
        XCTAssertFalse(model.isFixture)
        XCTAssertNil(model.fixtureName)
        XCTAssertTrue(model.workspaceStore === composition?.workspaceStore)
        XCTAssertTrue(model.remoteActionStore === composition?.remoteActionStore)
    }

    func testProductionRootStartsWithNothingConfirmed() {
        let model = AppModel()

        XCTAssertNil(model.workspaceStore.workspace)
        XCTAssertTrue(model.workspaceStore.isStale)
        XCTAssertNil(model.hostName)
    }

    func testProductionStartNamesSelectedHostInsteadOfLexicalFirstHost() async throws {
        let secureStore = InMemorySecureStore()
        let pairedHostStore = PairedHostStore(secureStore: secureStore)
        let lexicalFirst = PairedHost(
            serverID: "server-a",
            serverName: "Lexical First",
            endpoint: HostEndpoint(
                host: "first.local",
                port: 5151,
                certificateFingerprint: String(repeating: "a", count: 64)
            ),
            clientID: "client-a",
            token: "token-a"
        )
        let selected = PairedHost(
            serverID: "server-z",
            serverName: "Selected Host",
            endpoint: HostEndpoint(
                host: "selected.local",
                port: 5252,
                certificateFingerprint: String(repeating: "b", count: 64)
            ),
            clientID: "client-z",
            token: "token-z"
        )
        try await pairedHostStore.save(lexicalFirst)
        try await pairedHostStore.save(selected)
        let transport = FakeTransport(scriptedMessages: [
            .legacy(.welcome(WelcomePayload(
                serverID: selected.serverID,
                serverName: selected.serverName,
                protocolVersion: 3,
                projectName: nil
            )))
        ])
        let composition = MobileAppComposition(
            transport: transport,
            pairedHostStore: pairedHostStore
        )
        let model = AppModel(productionComposition: composition)

        await model.start()

        XCTAssertEqual(model.hostName, selected.serverName)
    }

    func testHostNameRefreshesWhenProvisionalHostIsPromoted() async throws {
        let secureStore = InMemorySecureStore()
        let pairedHostStore = PairedHostStore(secureStore: secureStore)
        let first = makeHost(
            serverID: "server-a",
            serverName: "Host A",
            host: "a.local",
            fingerprint: String(repeating: "a", count: 64)
        )
        let second = makeHost(
            serverID: "server-b",
            serverName: "Host B",
            host: "b.local",
            fingerprint: String(repeating: "b", count: 64)
        )
        try await pairedHostStore.save(first)
        let transport = FakeTransport()
        let composition = MobileAppComposition(
            transport: transport,
            pairedHostStore: pairedHostStore
        )
        let model = AppModel(productionComposition: composition)

        let start = Task { await model.start() }
        try await waitForHello(on: transport)
        await transport.emit(.legacy(.welcome(makeWelcome(for: first))))
        await start.value
        let firstSnapshot = try await waitForSnapshotRequest(on: transport)
        await transport.emit(.control(.workspaceSnapshot(MobileWorkspaceSnapshotResult(
            requestID: firstSnapshot,
            sequence: 1,
            workspace: try makeWorkspace(revision: 1)
        ))))
        try await waitForHostName(first.serverName, in: model)

        await composition.connectionManager.disconnect()
        let connect = Task {
            await composition.connectionManager.connect(to: second.endpoint)
        }
        try await waitForHello(on: transport, occurrence: 2)
        await transport.emit(.legacy(.welcome(makeWelcome(for: second))))
        await connect.value
        let pairing = Task {
            try await composition.connectionManager.pair(code: "123456")
        }
        try await waitForPairRequest(on: transport)
        await transport.emit(.legacy(.pairAccepted(
            PairAcceptedPayload(token: "token-b")
        )))
        _ = try await pairing.value
        let secondSnapshot = try await waitForSnapshotRequest(
            on: transport,
            occurrence: 2
        )
        await transport.emit(.control(.workspaceSnapshot(MobileWorkspaceSnapshotResult(
            requestID: secondSnapshot,
            sequence: 1,
            workspace: try makeWorkspace(revision: 2)
        ))))

        try await waitForHostName(second.serverName, in: model)
        XCTAssertEqual(model.hostName, second.serverName)
    }

    func testReadinessChangeRefreshesHostNameWithoutAWorkspaceEmission() async throws {
        let secureStore = InMemorySecureStore()
        let pairedHostStore = PairedHostStore(secureStore: secureStore)
        let first = makeHost(
            serverID: "server-a",
            serverName: "Host A",
            host: "a.local",
            fingerprint: String(repeating: "a", count: 64)
        )
        let second = makeHost(
            serverID: "server-b",
            serverName: "Host B",
            host: "b.local",
            fingerprint: String(repeating: "b", count: 64)
        )
        try await pairedHostStore.save(first)
        let composition = MobileAppComposition(
            transport: FakeTransport(),
            pairedHostStore: pairedHostStore
        )
        let model = AppModel(productionComposition: composition)
        model.recordPairedHostName(first.serverName)
        try await waitForHostName(first.serverName, in: model)

        try await pairedHostStore.save(second)
        _ = try composition.hostReadiness.beginDiscovery()

        try await waitForHostName(second.serverName, in: model)
        XCTAssertEqual(model.hostName, second.serverName)
    }

    func testFixtureNameIsReadFromLaunchArguments() {
        XCTAssertEqual(
            AppModel.fixtureName(in: ["Psyche", "-uiFixture", "multiproject"]),
            "multiproject"
        )
        XCTAssertNil(AppModel.fixtureName(in: ["Psyche"]))
        XCTAssertNil(
            AppModel.fixtureName(in: ["Psyche", "-uiFixture"]),
            "A dangling flag must not select an unnamed fixture"
        )
        XCTAssertNil(
            AppModel.fixtureName(in: ["Psyche", "-uiFixture", ""]),
            "An empty name must fall through to production rather than trap"
        )
    }

    func testFixtureSendFailureFlagIsReadFromLaunchArguments() {
        XCTAssertTrue(
            AppModel.fixtureSendFails(
                in: ["Psyche", "-uiFixture", "multiproject", "-uiTerminalSendFailure"]
            )
        )
        XCTAssertFalse(
            AppModel.fixtureSendFails(in: ["Psyche", "-uiFixture", "multiproject"])
        )
    }

    func testFixtureCanDeterministicallyFailTerminalSends() async {
        let model = AppModel(
            fixture: WorkspaceFixtures.multiproject,
            fixtureSendFails: true
        )
        await model.terminalRegistry.show(primary: "web-home")

        let accepted = await model.terminalRegistry.send(
            Data("keep\r".utf8),
            toPane: "web-home"
        )

        XCTAssertFalse(accepted)
        XCTAssertNotNil(model.terminalRegistry.lastErrorMessage)
    }

    func testPairingRecordsTheHostForLaterContext() {
        let model = AppModel(fixture: WorkspaceFixtures.multiproject)

        model.recordPairedHostName("studio.local")

        XCTAssertEqual(model.hostName, "studio.local")
    }

    func testTailscalePairingRequiresPinnedEndpointAndASCIICode() throws {
        let pin = String(repeating: "ab", count: 32)
        for host in ["100.64.0.1", "100.127.255.254", "studio.team.ts.net"] {
            let input = try XCTUnwrap(TailnetPairing(address: " wss://\(host):4242#\(pin) ", code: "012345"))
            XCTAssertEqual(input.endpoint, HostEndpoint(host: host, port: 4242, certificateFingerprint: pin))
        }
        for invalid in ["100.63.255.255", "100.128.0.1", "100.64.0.256", "100.064.0.1",
                        "localhost", "bad@studio.team.ts.net", "a.ts.net.evil", "x..ts.net",
                        "studio.team.ts.net/path", "studio.team.ts.net?x"] {
            XCTAssertNil(TailnetPairing(address: "wss://\(invalid):4242#\(pin)", code: "012345"))
        }
        let base = "wss://100.64.0.1"
        for bad in ["\(base):0#\(pin)", "\(base):65536#\(pin)", "\(base):4242", "\(base):42#abc",
                    "ws://100.64.0.1:42#\(pin)", "\(base):42#\(pin)?code=012345"] {
            XCTAssertNil(TailnetPairing(address: bad, code: "012345"))
        }
        XCTAssertNil(TailnetPairing(address: "\(base):42#\(pin)", code: "１２３４５６"))
    }

    func testTailnetPairingUsesBridgeAndWaitsForLiveWorkspace() async throws {
        let transport = FakeTransport()
        let hosts = PairedHostStore(secureStore: InMemorySecureStore())
        let composition = MobileAppComposition(transport: transport, pairedHostStore: hosts)
        let model = AppModel(productionComposition: composition)
        let pin = String(repeating: "a", count: 64)
        let input = try XCTUnwrap(TailnetPairing(address: "wss://100.64.0.1:4242#\(pin)", code: "012345"))
        let host = makeHost(serverID: "test", serverName: "Studio", host: "100.64.0.1", fingerprint: pin)
        let attempt = Task { try await model.pair(input) }
        try await waitForHello(on: transport)
        await transport.emit(.legacy(.welcome(makeWelcome(for: host))))
        try await waitForPairRequest(on: transport)
        let before = try await hosts.hosts()
        XCTAssertTrue(before.isEmpty)
        await transport.emit(.legacy(.pairAccepted(PairAcceptedPayload(token: "synthetic"))))
        let request = try await waitForSnapshotRequest(on: transport)
        XCTAssertNotEqual(composition.hostReadiness.state, .ready)
        await transport.emit(.control(.workspaceSnapshot(MobileWorkspaceSnapshotResult(
            requestID: request, sequence: 1, workspace: try makeWorkspace(revision: 1)
        ))))
        try await attempt.value
        XCTAssertEqual(composition.hostReadiness.state, .ready)
        let selected = try await hosts.selectedHost()
        XCTAssertEqual(selected?.endpoint, input.endpoint)
        XCTAssertEqual(model.hostName, "Studio")
        await composition.connectionManager.disconnect()
    }

    func testTailnetTerminalFramesBindAfterStartupAndStayWithTheirHost() async throws {
        let transport = FakeTransport()
        let hosts = PairedHostStore(secureStore: InMemorySecureStore())
        let graph = MobileAppComposition(transport: transport, pairedHostStore: hosts)
        let model = AppModel(productionComposition: graph)
        await model.start()
        let registry = graph.terminalRegistry
        for index in 1...2 {
            let pin = String(repeating: String(index), count: 64)
            let address = "wss://100.64.0.\(index):4242#\(pin)"
            let input = try XCTUnwrap(TailnetPairing(address: address, code: "012345"))
            let host = makeHost(serverID: "mac-\(index)", serverName: "Mac", host: input.endpoint.host, fingerprint: pin)
            let attempt = Task { try await model.pair(input) }
            try await waitForHello(on: transport, occurrence: index)
            await transport.emit(.legacy(.welcome(makeWelcome(for: host))))
            try await waitForSentMessage(on: transport, description: "pair") {
                $0.filter { if case .legacy(.pair) = $0 { true } else { false } }.count == index
            }
            await transport.emit(.legacy(.pairAccepted(PairAcceptedPayload(token: "synthetic"))))
            let request = try await waitForSnapshotRequest(on: transport, occurrence: index)
            await transport.emit(.control(.workspaceSnapshot(MobileWorkspaceSnapshotResult(
                requestID: request, sequence: 1, workspace: try makeWorkspace(revision: index)
            ))))
            try await attempt.value
            XCTAssertNil(registry.session(forPane: "%1"))
            XCTAssertNil(registry.outputByPaneID["%1"])
            XCTAssertNil(registry.resumeSequence(forPane: "%1"))
            let attach = Task { await registry.show(primary: "%1") }
            try await waitForSentMessage(on: transport, description: "attach") {
                if case .control(.attachPane) = $0.last { true } else { false }
            }
            guard case .control(.attachPane(let message)) = await transport.sentMessages.last else {
                return XCTFail("Expected terminal attachment")
            }
            XCTAssertNil(message.sinceSequence)
            await transport.emit(.control(.attachPane(MobilePaneAttachResult(
                requestID: message.requestID, streamID: "same", id: "%1",
                latestSequence: 0, hasReplay: false, replayMode: .replace
            ))))
            await attach.value
            let bytes = Data("mac-\(index)".utf8)
            await transport.emit(TerminalBinaryFrame(streamID: "same", sequence: 1, payload: bytes))
            for _ in 0..<100 where registry.outputByPaneID["%1"] != bytes {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertEqual(registry.outputByPaneID["%1"], bytes)
        }
        await graph.connectionManager.disconnect()
    }

    func testManualPairingSupersedesStalledStoredHelloWithoutReusingToken() async throws {
        let transport = FakeTransport()
        let hosts = PairedHostStore(secureStore: InMemorySecureStore())
        let saved = makeHost(serverID: "old", serverName: "Old Mac", host: "100.64.0.1",
                             fingerprint: String(repeating: "a", count: 64))
        try await hosts.save(saved)
        let graph = MobileAppComposition(transport: transport, pairedHostStore: hosts)
        let model = AppModel(productionComposition: graph)
        let startup = Task { await model.start() }
        defer { startup.cancel() }
        try await waitForHello(on: transport)

        let pin = String(repeating: "b", count: 64)
        let input = try XCTUnwrap(TailnetPairing(address: "wss://100.64.0.2:4242#\(pin)", code: "012345"))
        let host = makeHost(serverID: "new", serverName: "New Mac", host: input.endpoint.host, fingerprint: pin)
        let attempt = Task { try await model.pair(input) }
        defer { attempt.cancel() }
        try await waitForHello(on: transport, occurrence: 2)
        let endpoints = await transport.connectionAttempts
        XCTAssertEqual(endpoints, [saved.endpoint, input.endpoint])
        guard case .legacy(.hello(let hello)) = await transport.sentMessages.last else {
            return XCTFail("Expected a fresh hello")
        }
        XCTAssertNil(hello.token)
        await transport.emit(.legacy(.welcome(makeWelcome(for: host))))
        try await waitForPairRequest(on: transport)
        let before = try await hosts.selectedHost()
        XCTAssertEqual(before, saved)
        await transport.emit(.legacy(.pairAccepted(PairAcceptedPayload(token: "synthetic"))))
        let request = try await waitForSnapshotRequest(on: transport)
        await transport.emit(.control(.workspaceSnapshot(MobileWorkspaceSnapshotResult(
            requestID: request, sequence: 1, workspace: try makeWorkspace(revision: 1)
        ))))
        try await attempt.value
        await startup.value
        let selected = try await hosts.selectedHost()
        XCTAssertEqual(selected?.serverID, host.serverID)
        await graph.connectionManager.disconnect()
    }

    func testTailnetPairingRefusesChangedPinBeforeSendingCode() async throws {
        let transport = FakeTransport()
        let hosts = PairedHostStore(secureStore: InMemorySecureStore())
        let saved = makeHost(serverID: "test", serverName: "Studio", host: "100.64.0.1",
                             fingerprint: String(repeating: "a", count: 64))
        try await hosts.save(saved)
        let composition = MobileAppComposition(transport: transport, pairedHostStore: hosts)
        let model = AppModel(productionComposition: composition)
        let pin = String(repeating: "b", count: 64)
        let input = try XCTUnwrap(TailnetPairing(address: "wss://100.64.0.1:4242#\(pin)", code: "012345"))
        let attempt = Task { try await model.pair(input) }
        try await waitForHello(on: transport)
        await transport.emit(.legacy(.welcome(makeWelcome(for: saved))))
        do {
            try await attempt.value
            XCTFail("A different fingerprint must not silently replace an existing pin")
        } catch {
            XCTAssertEqual(error as? TailnetPairingError, .changedPin)
        }
        let sent = await transport.sentMessages
        XCTAssertEqual(sent.count, 1)
        let stored = try await hosts.selectedHost()
        XCTAssertEqual(stored, saved)
    }

    func testTailnetRejectionAndCancellationNeverReportSuccess() async throws {
        for cancel in [false, true] {
            let transport = FakeTransport()
            let hosts = PairedHostStore(secureStore: InMemorySecureStore())
            let graph = MobileAppComposition(transport: transport, pairedHostStore: hosts)
            let model = AppModel(productionComposition: graph)
            let pin = String(repeating: "b", count: 64)
            let input = try XCTUnwrap(TailnetPairing(address: "wss://100.64.0.1:4242#\(pin)", code: "012345"))
            let host = makeHost(serverID: "test", serverName: "Studio", host: "100.64.0.1", fingerprint: pin)
            let attempt = Task { try await model.pair(input) }
            try await waitForHello(on: transport)
            await transport.emit(.legacy(.welcome(makeWelcome(for: host))))
            try await waitForPairRequest(on: transport)
            if cancel {
                attempt.cancel()
            } else {
                await transport.emit(.legacy(.pairRejected(PairRejectedPayload(reason: "invalid_code"))))
            }
            do {
                try await attempt.value
                XCTFail("Only an accepted pairing and published workspace can succeed")
            } catch {
                if !cancel { XCTAssertEqual(error as? TailnetPairingError, .rejected) }
            }
            let records = try await hosts.hosts()
            XCTAssertTrue(records.isEmpty)
            XCTAssertNil(model.hostName)
        }
    }

    private func makeHost(
        serverID: String,
        serverName: String,
        host: String,
        fingerprint: String
    ) -> PairedHost {
        PairedHost(
            serverID: serverID,
            serverName: serverName,
            endpoint: HostEndpoint(
                host: host,
                port: 4242,
                certificateFingerprint: fingerprint
            ),
            clientID: "client-\(serverID)",
            token: "token-\(serverID)"
        )
    }

    private func makeWelcome(for host: PairedHost) -> WelcomePayload {
        WelcomePayload(
            serverID: host.serverID,
            serverName: host.serverName,
            protocolVersion: 3,
            projectName: nil
        )
    }

    private func makeWorkspace(revision: Int) throws -> WorkspaceSnapshot {
        try JSONDecoder().decode(
            WorkspaceSnapshot.self,
            from: Data(#"{"revision":\#(revision),"projects":[]}"#.utf8)
        )
    }

    private func waitForHello(
        on transport: FakeTransport,
        occurrence: Int = 1
    ) async throws {
        try await waitForSentMessage(
            on: transport,
            description: "hello \(occurrence)"
        ) { messages in
            messages.filter {
                if case .legacy(.hello) = $0 { return true }
                return false
            }.count >= occurrence
        }
    }

    private func waitForPairRequest(on transport: FakeTransport) async throws {
        try await waitForSentMessage(on: transport, description: "pair request") {
            $0.contains {
                if case .legacy(.pair) = $0 { return true }
                return false
            }
        }
    }

    private func waitForSnapshotRequest(
        on transport: FakeTransport,
        occurrence: Int = 1
    ) async throws -> String {
        try await waitForSentMessage(
            on: transport,
            description: "workspace snapshot \(occurrence)"
        ) { messages in
            messages.compactMap { message -> String? in
                guard case let .control(.workspaceSnapshot(request)) = message else {
                    return nil
                }
                return request.requestID
            }.count >= occurrence
        }
        let requests = await transport.sentMessages.compactMap { message -> String? in
            guard case let .control(.workspaceSnapshot(request)) = message else {
                return nil
            }
            return request.requestID
        }
        return requests[occurrence - 1]
    }

    private func waitForHostName(
        _ expected: String,
        in model: AppModel
    ) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(2))
        while model.hostName != expected, clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard model.hostName == expected else {
            throw AppModelTestError.timedOut("host name \(expected)")
        }
    }

    private func waitForSentMessage(
        on transport: FakeTransport,
        description: String,
        predicate: ([MobileClientMessage]) -> Bool
    ) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(2))
        while clock.now < deadline {
            if predicate(await transport.sentMessages) {
                return
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw AppModelTestError.timedOut(description)
    }
}

private enum AppModelTestError: Error {
    case timedOut(String)
}
