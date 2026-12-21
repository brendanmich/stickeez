// swift-tools-version:5.9
// Phase 0, spike 4: CryptoKit ↔ WebCrypto interop (HKDF, AES-GCM, HMAC, P-256 ECDH) and a
// Secure Enclave check. Throwaway code; see ../../docs/adr/.
import PackageDescription

let package = Package(
    name: "CryptoProbe",
    platforms: [.macOS(.v14)],
    targets: [.executableTarget(name: "CryptoProbe")]
)
