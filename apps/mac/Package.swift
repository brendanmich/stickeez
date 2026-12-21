// swift-tools-version:6.0
// The stickeez Mac agent (IMPLEMENTATION_PLAN.md §4). Built from source on each user's Mac with
// Command Line Tools and signed with a local self-signed identity (scripts/mac/build.sh).
import PackageDescription

let package = Package(
    name: "Stickeez",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(path: "../../packages/StickeezCrypto"),
        .package(path: "../../packages/StickiesBridge"),
        .package(url: "https://github.com/automerge/automerge-swift", exact: "0.7.2"),
    ],
    targets: [
        // Everything testable without a UI: accounts, keys, docs, sync.
        .target(
            name: "StickeezCore",
            dependencies: [
                "StickeezCrypto", "StickiesBridge",
                .product(name: "Automerge", package: "automerge-swift"),
            ]
        ),
        // The menu-bar app and its headless CLI mode.
        .executableTarget(name: "Stickeez", dependencies: ["StickeezCore"]),
        // Needs Xcode's toolchain (Swift Testing).
        .testTarget(name: "StickeezCoreTests", dependencies: ["StickeezCore"]),
    ],
    swiftLanguageModes: [.v5]
)
