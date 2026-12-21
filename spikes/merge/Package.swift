// swift-tools-version:5.9
// Phase 0, spike 3: forked-heads three-way merge in automerge-swift (IMPLEMENTATION_PLAN.md §4.3).
// Throwaway code; see ../../docs/adr/.
import PackageDescription

let package = Package(
    name: "MergeProbe",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(url: "https://github.com/automerge/automerge-swift", from: "0.7.2"),
    ],
    targets: [
        .executableTarget(name: "MergeProbe", dependencies: [.product(name: "Automerge", package: "automerge-swift")]),
    ]
)
