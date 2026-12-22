// Renders the app icon from icon-source.png (square, opaque artwork). Run by make-icon.sh, which
// turns the PNGs into AppIcon.icns and the PWA's icons.
// Usage: swift make-icon.swift <source.png> <out.png> [--opaque]
//   default:   the macOS shape: a rounded square in the central 824 × 824 of 1024, with a shadow
//   --opaque:  the artwork full-bleed, for iOS, which rounds the corners itself
import AppKit

let args = CommandLine.arguments
let source = NSImage(contentsOfFile: args[1])!
let size: CGFloat = 1024
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
NSGraphicsContext.current!.imageInterpolation = .high
if args.contains("--opaque") {
    source.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
} else {
    let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
    let shape = NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185)
    let ctx = NSGraphicsContext.current!.cgContext
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 28, color: NSColor.black.withAlphaComponent(0.3).cgColor)
    NSColor.white.setFill()
    shape.fill()
    ctx.restoreGState()
    shape.addClip()
    source.draw(in: tile)
}
image.unlockFocus()
let rep = NSBitmapImageRep(data: image.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[2]))
