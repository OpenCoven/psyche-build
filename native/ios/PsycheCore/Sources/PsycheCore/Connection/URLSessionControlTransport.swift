import Foundation
import Network
import Security

protocol ControlWebSocketTask: Sendable {
    func resume() async
    func cancel() async
    func send(_ message: URLSessionWebSocketTask.Message) async throws
    func receive() async throws -> URLSessionWebSocketTask.Message
}

protocol ControlWebSocketSession: Sendable {
    func makeWebSocketTask(with url: URL) async -> any ControlWebSocketTask
    func invalidateAndCancel() async
}

protocol ControlWebSocketSessionFactory: Sendable {
    func makeSession(delegate: PinnedCertificateDelegate) -> any ControlWebSocketSession
}

public enum URLSessionControlTransportError: Error, Sendable, Equatable, LocalizedError {
    case invalidEndpoint
    case notConnected
    case malformedInboundFrame
    case certificatePinRejected

    public var errorDescription: String? {
        switch self {
        case .invalidEndpoint:
            "The paired host address is invalid. Re-pair this device with the host."
        case .notConnected:
            "The control connection is not active."
        case .malformedInboundFrame:
            "The host sent a malformed control frame."
        case .certificatePinRejected:
            "The host certificate does not match the pinned fingerprint. Re-pair this device with the host."
        }
    }
}

public actor URLSessionControlTransport: PsycheTransport {
    private let sessionFactory: any ControlWebSocketSessionFactory

    private var generation: UInt64 = 0
    private var pinDelegate: PinnedCertificateDelegate?
    private var session: (any ControlWebSocketSession)?
    private var socket: (any ControlWebSocketTask)?
    private var receiveTask: Task<Void, Never>?
    private var messageStream: AsyncStream<MobileServerMessage>?
    private var messageContinuation: AsyncStream<MobileServerMessage>.Continuation?
    private var binaryStream: AsyncStream<TerminalBinaryFrame>?
    private var binaryContinuation: AsyncStream<TerminalBinaryFrame>.Continuation?
    private var storedLastFailure: URLSessionControlTransportError?

    public init() {
        sessionFactory = LiveControlWebSocketSessionFactory()
    }

    init(sessionFactory: any ControlWebSocketSessionFactory) {
        self.sessionFactory = sessionFactory
    }

    deinit {
        receiveTask?.cancel()
        messageContinuation?.finish()
        binaryContinuation?.finish()
    }

    public func connect(to endpoint: HostEndpoint) async throws {
        let delegate = try PinnedCertificateDelegate(
            certificateFingerprint: endpoint.certificateFingerprint
        )
        let url = try Self.webSocketURL(for: endpoint)

        generation &+= 1
        let connectionGeneration = generation
        await clearConnection()
        try ensureCurrent(connectionGeneration)
        storedLastFailure = nil

        let (messageStream, messageContinuation) = AsyncStream<MobileServerMessage>.makeStream()
        let (binaryStream, binaryContinuation) = AsyncStream<TerminalBinaryFrame>.makeStream()
        self.messageStream = messageStream
        self.messageContinuation = messageContinuation
        self.binaryStream = binaryStream
        self.binaryContinuation = binaryContinuation
        pinDelegate = delegate

        let session = sessionFactory.makeSession(delegate: delegate)
        self.session = session
        let socket = await session.makeWebSocketTask(with: url)
        guard generation == connectionGeneration else {
            await socket.cancel()
            throw CancellationError()
        }
        self.socket = socket

        await socket.resume()
        try ensureCurrent(connectionGeneration)

        receiveTask = Task { [weak self, socket] in
            do {
                while !Task.isCancelled {
                    let message = try await socket.receive()
                    try Task.checkCancellation()
                    guard let self,
                          try await self.route(message, for: connectionGeneration) else {
                        return
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                await self?.terminateConnection(for: connectionGeneration)
            }
        }
    }

    public func disconnect() async {
        generation &+= 1
        await clearConnection()
    }

    public func send(_ message: MobileClientMessage) async throws {
        guard let socket else {
            throw URLSessionControlTransportError.notConnected
        }
        let data = try JSONEncoder().encode(message)
        try await socket.send(.string(String(decoding: data, as: UTF8.self)))
    }

    public func incomingMessages() async -> AsyncStream<MobileServerMessage> {
        messageStream ?? Self.finishedStream()
    }

    public func incomingBinaryFrames() async -> AsyncStream<TerminalBinaryFrame> {
        binaryStream ?? Self.finishedStream()
    }

    private func route(
        _ message: URLSessionWebSocketTask.Message,
        for connectionGeneration: UInt64
    ) throws -> Bool {
        guard generation == connectionGeneration else { return false }

        switch message {
        case .string(let string):
            let decoded = try JSONDecoder().decode(
                MobileServerMessage.self,
                from: Data(string.utf8)
            )
            messageContinuation?.yield(decoded)
        case .data(let data):
            if (try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)) != nil {
                let decoded = try JSONDecoder().decode(MobileServerMessage.self, from: data)
                messageContinuation?.yield(decoded)
            } else {
                guard let frame = try? TerminalBinaryFrame.decode(data) else {
                    throw URLSessionControlTransportError.malformedInboundFrame
                }
                binaryContinuation?.yield(frame)
            }
        @unknown default:
            throw URLSessionControlTransportError.malformedInboundFrame
        }

        return true
    }

    /// The reason the last connection ended, when the transport can name one.
    /// A pin rejection arrives as an ordinary socket error, so the streams
    /// finish either way; this is what turns that silence into re-pair guidance.
    public func lastFailure() -> URLSessionControlTransportError? {
        storedLastFailure
    }

    private func terminateConnection(for connectionGeneration: UInt64) async {
        guard generation == connectionGeneration else { return }
        generation &+= 1
        await clearConnection()
    }

    private func clearConnection() async {
        let receiveTask = self.receiveTask
        let socket = self.socket
        let session = self.session
        let messageContinuation = self.messageContinuation
        let binaryContinuation = self.binaryContinuation

        self.receiveTask = nil
        self.socket = nil
        self.session = nil
        if pinDelegate?.didRejectPin == true { storedLastFailure = .certificatePinRejected }
        pinDelegate = nil
        messageStream = nil
        self.messageContinuation = nil
        binaryStream = nil
        self.binaryContinuation = nil

        receiveTask?.cancel()
        messageContinuation?.finish()
        binaryContinuation?.finish()
        await socket?.cancel()
        await session?.invalidateAndCancel()
    }

    private func ensureCurrent(_ connectionGeneration: UInt64) throws {
        guard generation == connectionGeneration else {
            throw CancellationError()
        }
    }

    private static func webSocketURL(for endpoint: HostEndpoint) throws -> URL {
        guard !endpoint.host.isEmpty, (1...65_535).contains(endpoint.port) else {
            throw URLSessionControlTransportError.invalidEndpoint
        }

        var host = endpoint.host
        if host.hasPrefix("["), host.hasSuffix("]") {
            host.removeFirst()
            host.removeLast()
        }

        var components = URLComponents()
        components.scheme = "wss"
        components.host = host.contains(":") ? "[\(host)]" : host
        components.port = endpoint.port
        guard let url = components.url else {
            throw URLSessionControlTransportError.invalidEndpoint
        }
        return url
    }

    private static func finishedStream<Element: Sendable>() -> AsyncStream<Element> {
        AsyncStream { continuation in
            continuation.finish()
        }
    }
}

private struct LiveControlWebSocketSessionFactory: ControlWebSocketSessionFactory {
    func makeSession(delegate: PinnedCertificateDelegate) -> any ControlWebSocketSession {
        let configuration = URLSessionConfiguration.ephemeral
        return LiveControlWebSocketSession(delegate: delegate, session: URLSession(
            configuration: configuration,
            delegate: delegate,
            delegateQueue: nil
        ))
    }
}

private final class LiveControlWebSocketSession: ControlWebSocketSession, @unchecked Sendable {
    private let session: URLSession

    private let delegate: PinnedCertificateDelegate

    init(delegate: PinnedCertificateDelegate, session: URLSession) {
        self.delegate = delegate
        self.session = session
    }

    func makeWebSocketTask(with url: URL) async -> any ControlWebSocketTask {
        if let host = url.host, HostEndpoint.isTailnetAddress(host) {
            return PinnedTailnetSocket(url: url, delegate: delegate)
        }
        return LiveControlWebSocketTask(session.webSocketTask(with: url))
    }

    func invalidateAndCancel() async {
        session.invalidateAndCancel()
    }
}

private final class LiveControlWebSocketTask: ControlWebSocketTask, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    init(_ task: URLSessionWebSocketTask) {
        self.task = task
    }

    func resume() async {
        task.resume()
    }

    func cancel() async {
        task.cancel(with: .goingAway, reason: nil)
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        try await task.send(message)
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        try await task.receive()
    }
}

extension HostEndpoint {
    public static func isTailnetAddress(_ host: String) -> Bool {
        guard host.utf8.allSatisfy({ $0 < 128 }) else { return false }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        if host.hasSuffix(".ts.net") {
            return host.count <= 253 && labels.count >= 4 && labels.allSatisfy { label in
                (1...63).contains(label.count) && label.first != "-" && label.last != "-" &&
                label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
            }
        }
        let bytes = labels.compactMap { UInt8($0) }
        return labels.count == 4 && bytes.count == 4 && bytes[0] == 100 &&
            (64...127).contains(bytes[1]) && bytes.map(String.init).joined(separator: ".") == host
    }
}

/// The bridge uses a self-signed leaf. URLSession can reject it even after
/// the pin matches. A direct TLS WebSocket lets us require that exact leaf
/// without an app-wide ATS exception, redirects, or a plaintext fallback.
private final class PinnedTailnetSocket: ControlWebSocketTask {
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "ai.opencoven.psyche.tailnet")

    init(url: URL, delegate: PinnedCertificateDelegate) {
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
        // Every new pairing must verify the leaf against this attempt's pin.
        sec_protocol_options_set_tls_resumption_enabled(tls.securityProtocolOptions, false)
        sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { _, trust, complete in
            complete(delegate.accepts(sec_trust_copy_ref(trust).takeRetainedValue()))
        }, queue)
        let parameters = NWParameters(tls: tls)
        let webSocket = NWProtocolWebSocket.Options()
        webSocket.autoReplyPing = true
        webSocket.maximumMessageSize = 1 << 20
        parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
        connection = NWConnection(to: .url(url), using: parameters)
    }

    func resume() async {
        connection.stateUpdateHandler = { [weak connection] state in
            if case .waiting = state { connection?.cancel() }
        }
        connection.start(queue: queue)
    }

    func cancel() async {
        connection.cancel()
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        guard case .string(let text) = message else {
            throw URLSessionControlTransportError.malformedInboundFrame
        }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
            let context = NWConnection.ContentContext(identifier: "control", metadata: [metadata])
            connection.send(content: Data(text.utf8), contentContext: context, isComplete: true,
                            completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            })
        }
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        while true {
            let message: URLSessionWebSocketTask.Message? = try await withCheckedThrowingContinuation { continuation in
                connection.receiveMessage { data, context, _, error in
                    if let error { return continuation.resume(throwing: error) }
                    let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                        as? NWProtocolWebSocket.Metadata
                    switch metadata?.opcode {
                    case .ping, .pong:
                        continuation.resume(returning: nil)
                    case .text:
                        guard let data, let text = String(data: data, encoding: .utf8) else {
                            return continuation.resume(throwing: URLSessionControlTransportError.malformedInboundFrame)
                        }
                        continuation.resume(returning: .string(text))
                    case .binary:
                        continuation.resume(returning: .data(data ?? Data()))
                    default:
                        continuation.resume(throwing: URLSessionControlTransportError.notConnected)
                    }
                }
            }
            if let message { return message }
        }
    }
}
