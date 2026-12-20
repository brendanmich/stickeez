import AppKit

_ = NSApplication.shared
if CommandLine.arguments.contains("--inspect") { runInspect() }
else if CommandLine.arguments.contains("--phase2") { runPhase2() } else { runPhase1() }
