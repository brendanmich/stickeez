// Draws the app icon: a yellow sticky note with a folded corner and a sync badge. Run by
// make-icon.sh, which turns the PNG into AppIcon.icns and the PWA's icons.
// Usage: swift make-icon.swift <out.png> [--opaque]   (--opaque: on a solid background, for iOS)
import AppKit

let size: CGFloat = 1024
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
let ctx = NSGraphicsContext.current!.cgContext
if CommandLine.arguments.contains("--opaque") {
    NSColor(calibratedRed: 0.957, green: 0.945, blue: 0.918, alpha: 1).setFill()
    NSRect(x: 0, y: 0, width: size, height: size).fill()
}

// macOS icon grid: the artwork sits in the central 824 × 824 square.
let note = NSRect(x: 100, y: 100, width: 824, height: 824)
let fold: CGFloat = 190

// Note body with the bottom-right corner cut off for the fold, and a soft shadow.
let body = NSBezierPath()
body.move(to: NSPoint(x: note.minX, y: note.maxY))
body.line(to: NSPoint(x: note.maxX, y: note.maxY))
body.line(to: NSPoint(x: note.maxX, y: note.minY + fold))
body.line(to: NSPoint(x: note.maxX - fold, y: note.minY))
body.line(to: NSPoint(x: note.minX, y: note.minY))
body.close()
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 36, color: NSColor.black.withAlphaComponent(0.28).cgColor)
NSColor(calibratedRed: 1.0, green: 0.90, blue: 0.42, alpha: 1).setFill()
body.fill()
ctx.restoreGState()
NSGradient(starting: NSColor(calibratedRed: 1.0, green: 0.94, blue: 0.55, alpha: 1),
           ending: NSColor(calibratedRed: 0.99, green: 0.84, blue: 0.30, alpha: 1))!.draw(in: body, angle: -90)

// The fold.
let flap = NSBezierPath()
flap.move(to: NSPoint(x: note.maxX, y: note.minY + fold))
flap.line(to: NSPoint(x: note.maxX - fold, y: note.minY + fold))
flap.line(to: NSPoint(x: note.maxX - fold, y: note.minY))
flap.close()
NSColor(calibratedRed: 0.93, green: 0.74, blue: 0.20, alpha: 1).setFill()
flap.fill()

// Handwriting-ish lines.
NSColor(calibratedRed: 0.55, green: 0.45, blue: 0.20, alpha: 0.45).setStroke()
for (i, width) in [560.0, 620.0, 470.0].enumerated() {
    let y = note.maxY - 190 - CGFloat(i) * 120
    let line = NSBezierPath()
    line.lineWidth = 34
    line.lineCapStyle = .round
    line.move(to: NSPoint(x: note.minX + 110, y: y))
    line.line(to: NSPoint(x: note.minX + 110 + width, y: y))
    line.stroke()
}

// Sync badge, bottom left.
let badge = NSRect(x: note.minX + 80, y: note.minY + 70, width: 260, height: 260)
NSColor(calibratedRed: 0.18, green: 0.45, blue: 0.95, alpha: 1).setFill()
NSBezierPath(ovalIn: badge).fill()
let config = NSImage.SymbolConfiguration(pointSize: 150, weight: .bold).applying(.init(paletteColors: [.white]))
if let arrows = NSImage(systemSymbolName: "arrow.triangle.2.circlepath", accessibilityDescription: nil)?.withSymbolConfiguration(config) {
    let s = arrows.size
    arrows.draw(in: NSRect(x: badge.midX - s.width / 2, y: badge.midY - s.height / 2, width: s.width, height: s.height))
}

image.unlockFocus()
let rep = NSBitmapImageRep(data: image.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
