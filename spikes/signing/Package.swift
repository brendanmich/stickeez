// swift-tools-version:5.9
// Phase 0, spike 7: free signing path. Throwaway code; see README.md.
import PackageDescription

let package = Package(
    name: "SigningProbe",
    platforms: [.macOS(.v14)],
    dependencies: [
        // Pulled in only to prove the binary target links with Command Line Tools alone.
        .package(url: "https://github.com/automerge/automerge-swift", from: "0.7.2"),
    ],
    targets: [
        .executableTarget(
            name: "SigningProbe",
            dependencies: [.product(name: "Automerge", package: "automerge-swift")]
        ),
    ]
)
