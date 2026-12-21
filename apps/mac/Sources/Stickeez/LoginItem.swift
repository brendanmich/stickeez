import Foundation
import ServiceManagement

/// The bundled LaunchAgent (`Contents/Library/LaunchAgents/org.stickeez.agent.plist`): launchd
/// starts the agent at login and restarts it if it crashes; Quit exits 0, which keeps it quit
/// (plan §4.1: RunAtLoad, KeepAlive = { SuccessfulExit = false }).
enum LoginItem {
    static let label = "org.stickeez.agent"
    static var service: SMAppService { SMAppService.agent(plistName: "\(label).plist") }

    static var status: SMAppService.Status { service.status }

    /// True when this process was started by launchd for our LaunchAgent.
    static var isLaunchdInstance: Bool {
        ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"] == label
    }

    static func register() throws {
        if service.status != .enabled { try service.register() }
    }

    static func unregister() throws {
        try service.unregister()
    }

    static func describe(_ s: SMAppService.Status) -> String {
        switch s {
        case .enabled: return "enabled"
        case .notRegistered: return "not registered (finish setup in the app)"
        case .requiresApproval: return "needs approval in System Settings → General → Login Items"
        // Also what macOS reports for an agent that was never registered.
        case .notFound: return "not registered yet (finish setup in the app); if setup is done, rebuild with scripts/mac/build.sh"
        @unknown default: return "unknown"
        }
    }
}
