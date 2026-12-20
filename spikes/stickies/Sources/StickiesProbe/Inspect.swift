// Read-only: describes the spike window's sheet and frame. Uses AX only (no file access).
import AppKit
import ApplicationServices
import Foundation

func runInspect() {
    log["phase"] = "inspect"
    guard AXIsProcessTrusted(),
          let stickies = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Stickies").first else {
        finish("needs-ax-or-stickies")
    }
    let app = AXUIElementCreateApplication(stickies.processIdentifier)
    let wins = (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    guard let spike = wins.first(where: { text($0)?.contains("STICKEEZ-SPIKE-") == true }) else { finish("no-spike-window") }
    let sheets = children(spike).filter { role($0) == kAXSheetRole }
    record("spike", ["frameAX": frame(spike).map { NSStringFromRect($0) } as Any,
                     "screenHeight": NSScreen.screens.first?.frame.height as Any,
                     "sheets": sheets.map { ["text": staticTexts($0), "buttons": buttons($0).map(title)] }])
    if CommandLine.arguments.contains("--revert"), let sheet = sheets.first,
       let revert = buttons(sheet).first(where: { title($0) == "Revert" }) {
        let press = AXUIElementPerformAction(revert, kAXPressAction as CFString)
        usleep(1_500_000)
        record("revert", ["press": press.rawValue,
                          "sheetsAfter": children(spike).filter { role($0) == kAXSheetRole }.count,
                          "axTextAfter": text(spike) ?? "",
                          "axShowsExternalWrite": text(spike)?.contains("EXTERNAL") == true])
    }
    finish("done")
}
