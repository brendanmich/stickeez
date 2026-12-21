// swift-tools-version:6.0
// Reading macOS Stickies and bridging notes to Automerge docs (IMPLEMENTATION_PLAN.md §4.2–4.3,
// ADR 0002, ADR 0003). Writing into Stickies arrives in Phase 4.
import PackageDescription

let package = Package(
    name: "StickiesBridge",
    platforms: [.macOS(.v14)],
    products: [.library(name: "StickiesBridge", targets: ["StickiesBridge"])],
    dependencies: [
        .package(url: "https://github.com/automerge/automerge-swift", exact: "0.7.2"),
    ],
    targets: [
        .target(name: "StickiesBridge", dependencies: [.product(name: "Automerge", package: "automerge-swift")]),
        // Tests need Xcode's toolchain (Swift Testing); the library builds with Command Line Tools.
        .testTarget(name: "StickiesBridgeTests", dependencies: ["StickiesBridge"]),
    ],
    swiftLanguageModes: [.v5]
)
