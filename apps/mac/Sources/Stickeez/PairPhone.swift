import AppKit
import CoreImage.CIFilterBuiltins
import StickeezCore
import SwiftUI

/// The "Pair a Phone" window (plan §8.4): a QR code and a typed code, until a phone pairs.
@MainActor
final class PairModel: ObservableObject {
    enum Phase: Equatable {
        case starting
        case showing(qr: String, code: String, expires: Date)
        case paired(String)
        case failed(String)
    }

    @Published var phase: Phase = .starting
    @Published var note: String?
    private var pairing: PhonePairing?
    private var task: Task<Void, Never>?

    func start(agent: Agent?) {
        stop()
        phase = .starting
        note = nil
        guard let agent else { phase = .failed("Stickeez is still starting. Try again in a moment."); return }
        task = Task {
            do {
                let p = try await agent.startPairing()
                // Closed, or restarted, while the code was being made: drop this one.
                if Task.isCancelled { await p.cancel(); return }
                pairing = p
                phase = .showing(qr: p.qrText, code: p.code, expires: p.expiresAt)
                let end = await p.run { status in
                    await MainActor.run { [weak self] in
                        if case let .wrongCode(name) = status { self?.note = "\(name) entered a wrong code. Check the code and try again." }
                    }
                }
                switch end {
                case let .paired(name): phase = .paired(name)
                case let .failed(message): phase = .failed(message)
                default: break
                }
            } catch let e as APIError {
                phase = .failed(e.message)
            } catch {
                phase = .failed("Couldn't start pairing. \(error.localizedDescription)")
            }
        }
    }

    /// The window closed: stop waiting, and close the pairing on the server unless it finished.
    func stop() {
        task?.cancel()
        task = nil
        if let pairing { Task { await pairing.cancel() } }
        pairing = nil
    }
}

struct PairView: View {
    @ObservedObject var pair: PairModel
    let serverURL: String
    let restart: () -> Void
    let close: () -> Void

    static let size = CGSize(width: 420, height: 560)

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Pair a Phone").font(.title2.bold())
            switch pair.phase {
            case .starting:
                ProgressView("Getting a code…")
            case let .showing(qr, code, expires):
                Text("On your iPhone, open **\(serverURL)** in Safari and add it to your Home Screen (Share → Add to Home Screen). Open Stickeez from your Home Screen, choose **Pair with your Mac**, then scan this code:")
                    .fixedSize(horizontal: false, vertical: true)
                if let image = Self.qrImage(qr) {
                    Image(nsImage: image).interpolation(.none).resizable().frame(width: 220, height: 220)
                        .frame(maxWidth: .infinity)
                }
                Text("Or type this code instead:")
                Text(code).font(.system(.title2, design: .monospaced)).textSelection(.enabled)
                    .frame(maxWidth: .infinity)
                Text("The code works once and expires at \(expires.formatted(date: .omitted, time: .shortened)). Only a phone with this code can get the key to your notes, so don't share it.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if let note = pair.note { Text(note).foregroundStyle(.orange) }
            case let .paired(name):
                Label("\(name) is paired. Your notes appear on it in a moment.", systemImage: "checkmark.circle.fill")
                    .foregroundStyle(.green)
                Button("Done", action: close).keyboardShortcut(.defaultAction)
            case let .failed(message):
                Text(message).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                Button("Get a New Code", action: restart)
            }
            Spacer(minLength: 0)
        }
        .padding(24)
        .frame(width: Self.size.width, height: Self.size.height, alignment: .topLeading)
    }

    static func qrImage(_ text: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
              let cg = CIContext().createCGImage(output, from: output.extent) else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: output.extent.width, height: output.extent.height))
    }
}
