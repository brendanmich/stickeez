// swift-tools-version:5.9
// Phase 0, spikes 1-2: Stickies persistence and AX writing. Throwaway code; see ../../docs/adr/.
import PackageDescription

let package = Package(
    name: "StickiesProbe",
    platforms: [.macOS(.v14)],
    targets: [.executableTarget(name: "StickiesProbe")]
)
