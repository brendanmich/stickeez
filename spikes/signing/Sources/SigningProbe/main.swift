// Probe launched as its own app (via `open`) so TCC attributes checks to it, not the terminal.
// Usage: SigningProbe --out <result.json> [--kc-write | --kc-delete]
// Never prints note names or contents: only counts and status codes.
import ApplicationServices
import Automerge
import Foundation
import Security

let buildStamp = "v5-clt" // replaced per build

func arg(_ name: String) -> String? {
    let a = CommandLine.arguments
    guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
    return a[i + 1]
}

var result: [String: Any] = ["buildStamp": buildStamp]

// Accessibility
result["axTrusted"] = AXIsProcessTrusted()

// Full Disk Access / other-app-data: try to list the Stickies container (count only)
let stickiesDir = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Containers/com.apple.Stickies/Data/Library/Stickies")
do {
    let items = try FileManager.default.contentsOfDirectory(atPath: stickiesDir.path)
    result["stickiesRead"] = "ok"
    result["stickiesNoteCount"] = items.filter { $0.hasSuffix(".rtfd") }.count
} catch {
    result["stickiesRead"] = "denied: \((error as NSError).code)"
}

// Keychain ACL: item created by build N in the login keychain (as production will), read by
// build N+1 with UI forbidden. -25308 = would have prompted, -25300 = not found, 0 = silent read.
let service = "org.stickeez.spike.signingprobe"
let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                           kSecAttrService as String: service,
                           kSecAttrAccount as String: "probe"]
SecKeychainSetUserInteractionAllowed(false)
if CommandLine.arguments.contains("--kc-write") {
    SecItemDelete(base as CFDictionary)
    var add = base
    add[kSecValueData as String] = Data("spike-\(buildStamp)".utf8)
    result["kcWrite"] = SecItemAdd(add as CFDictionary, nil)
}
if CommandLine.arguments.contains("--kc-delete") {
    result["kcDelete"] = SecItemDelete(base as CFDictionary)
} else {
    var query = base
    query[kSecReturnData as String] = true
    var out: CFTypeRef?
    result["kcRead"] = SecItemCopyMatching(query as CFDictionary, &out)
}

// Automerge binary target links and runs
do {
    let doc = Document()
    let text = try doc.putObject(obj: .ROOT, key: "text", ty: .Text)
    try doc.spliceText(obj: text, start: 0, delete: 0, value: "hello")
    result["automergeSaveBytes"] = doc.save().count
} catch {
    result["automergeError"] = "\(error)"
}

let data = try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
if let out = arg("--out") {
    try data.write(to: URL(fileURLWithPath: out))
} else {
    FileHandle.standardOutput.write(data)
}
