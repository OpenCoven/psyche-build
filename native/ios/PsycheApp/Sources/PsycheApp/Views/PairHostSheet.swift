import Foundation
import PsycheCore
import SwiftUI

/// A direct pinned bridge address copied from the Mac. The fragment is
/// consumed locally. Only host and port go to the transport.
struct TailnetPairing: Sendable {
    let endpoint: HostEndpoint
    let code: String

    init?(address: String, code: String) {
        guard code.utf8.count == 6, code.utf8.allSatisfy({ (48...57).contains($0) }),
              address.utf8.count <= 350 else { return nil }
        let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix("wss://"), text.utf8.allSatisfy({ $0 < 128 }) else { return nil }
        let parts = text.dropFirst(6).split(separator: "#", omittingEmptySubsequences: false)
        guard parts.count == 2, parts[1].count == 64,
              let pin = try? PinnedCertificateDelegate.normalizeFingerprint(String(parts[1])) else { return nil }
        let authority = parts[0].split(separator: ":", omittingEmptySubsequences: false)
        guard authority.count == 2, let port = UInt16(authority[1]), port > 0,
              String(port) == authority[1] else { return nil }
        let host = authority[0].lowercased()
        guard HostEndpoint.isTailnetAddress(host) else { return nil }
        endpoint = HostEndpoint(host: host, port: Int(port), certificateFingerprint: pin)
        self.code = code
    }
}

enum TailnetPairingError: LocalizedError {
    case changedPin, rejected, unavailable, timeout, interrupted

    var errorDescription: String? {
        switch self {
        case .changedPin:
            "The certificate changed. Verify the Mac and its certificate before trying again."
        case .rejected:
            "The Mac rejected the code. Run :pair again and check the six digits."
        case .unavailable:
            "Check Tailscale on both devices and copy the full address from the current :pair window."
        case .timeout:
            "The Mac didn’t confirm the workspace in time. Check the connection and try again."
        case .interrupted:
            "Couldn’t confirm this pairing. Check the Mac’s device list before trying again."
        }
    }
}

struct PairHostSheet: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var model: AppModel
    @State private var address = ""
    @State private var code = ""
    @State private var attempt: Task<Void, Never>?
    @State private var failure: String?
    @FocusState private var focused: Bool

    private var input: TailnetPairing? { TailnetPairing(address: address, code: code) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Label("Connect over Tailscale", systemImage: "laptopcomputer.and.iphone")
                        .font(.headline)
                    Text("Connect both devices to the same tailnet. In the Psyche Build terminal on your Mac, run :pair.")
                }
                Section {
                    TextField("wss://100.x.x.x:port#fingerprint", text: $address, axis: .vertical)
                        .lineLimit(1...5)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .font(.system(.footnote, design: .monospaced))
                        .accessibilityLabel("Tailscale pairing address")
                        .accessibilityIdentifier("pair-host-field")
                } header: {
                    Text("Pairing address")
                } footer: {
                    Text("Paste the full line from your Mac, including the certificate fingerprint. Only use an address from a Mac you trust.")
                }
                Section("Pairing code") {
                    SecureField("Six digits", text: $code)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                        .accessibilityIdentifier("pair-code-field")
                }
                if let failure {
                    Label(failure, systemImage: "exclamationmark.triangle")
                        .accessibilityIdentifier("pairing-error")
                } else if !address.isEmpty && TailnetPairing(address: address, code: "000000") == nil {
                    Text("Use the full Tailscale IPv4 or MagicDNS .ts.net address, port and fingerprint from :pair.")
                        .accessibilityIdentifier("pairing-validation")
                }
                if attempt != nil {
                    ProgressView("Verifying the Mac and syncing the workspace…")
                }
            }
            .disabled(attempt != nil)
            .focused($focused)
            .navigationTitle("Pair a host")
            .navigationBarTitleDisplayMode(.inline)
            .interactiveDismissDisabled(attempt != nil)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        attempt?.cancel()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Pair") { if let input { pair(input) } }
                        .disabled(input == nil || attempt != nil || model.isFixture)
                }
            }
        }
        .onDisappear { attempt?.cancel() }
    }

    private func pair(_ input: TailnetPairing) {
        focused = false
        failure = nil
        code = ""
        attempt = Task {
            defer { attempt = nil }
            do {
                try await model.pair(input)
                if !Task.isCancelled { dismiss() }
            } catch {
                failure = error.localizedDescription
            }
        }
    }
}
