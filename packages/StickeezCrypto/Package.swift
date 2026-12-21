// swift-tools-version:6.0
// docs/security/crypto.md v1 on CryptoKit. Must reproduce fixtures/crypto/v1.json exactly.
import PackageDescription

let package = Package(
    name: "StickeezCrypto",
    platforms: [.macOS(.v14)],
    products: [.library(name: "StickeezCrypto", targets: ["StickeezCrypto"])],
    targets: [
        .target(name: "StickeezCrypto"),
        // Tests need Xcode's toolchain (Swift Testing); the library itself builds with Command Line Tools.
        .testTarget(name: "StickeezCryptoTests", dependencies: ["StickeezCrypto"]),
    ],
    swiftLanguageModes: [.v6]
)
