#!/usr/bin/env swift
//
// Generate the checked-in macOS brand assets from the "Obsidian & Signal"
// design system:
//
//   apps/desktop/macos/Runner/Assets.xcassets/AppIcon.appiconset/*.png
//   apps/desktop/macos/Runner/Assets.xcassets/StatusIcon.imageset/*.png
//   apps/desktop/macos/dmg/background.png (+ @2x)
//
// Uses only CoreGraphics/CoreText/ImageIO from the macOS SDK, so there is no
// extra package to install and the output is reproducible:
//
//   swift apps/desktop/tool/generate_brand_assets.swift
//   swift apps/desktop/tool/generate_brand_assets.swift --icons-only
//   swift apps/desktop/tool/generate_brand_assets.swift --dmg-only
//
// Palette values are the dark-mode tokens in docs/design/tokens.json.

import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

// MARK: - Paths

let fileManager = FileManager.default
let scriptURL = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
let desktopDir = scriptURL.deletingLastPathComponent().deletingLastPathComponent()
let repoRoot = desktopDir.deletingLastPathComponent().deletingLastPathComponent()
let appIconSet = desktopDir
  .appendingPathComponent("macos/Runner/Assets.xcassets/AppIcon.appiconset", isDirectory: true)
let statusIconSet = desktopDir
  .appendingPathComponent("macos/Runner/Assets.xcassets/StatusIcon.imageset", isDirectory: true)
let dmgDir = desktopDir.appendingPathComponent("macos/dmg", isDirectory: true)

let arguments = Set(CommandLine.arguments.dropFirst())
let iconsOnly = arguments.contains("--icons-only")
let dmgOnly = arguments.contains("--dmg-only")
if iconsOnly && dmgOnly {
  FileHandle.standardError.write(Data("error: --icons-only and --dmg-only are mutually exclusive\n".utf8))
  exit(2)
}
let generateIcons = !dmgOnly
let generateDmg = !iconsOnly

// MARK: - Palette

func color(_ hex: UInt32, alpha: CGFloat = 1) -> CGColor {
  let red = CGFloat((hex >> 16) & 0xFF) / 255
  let green = CGFloat((hex >> 8) & 0xFF) / 255
  let blue = CGFloat(hex & 0xFF) / 255
  return CGColor(srgbRed: red, green: green, blue: blue, alpha: alpha)
}

let canvas = color(0x0A0B0D)
let surface = color(0x111317)
let raised = color(0x171A20)
let hairline = color(0x24282F)
let borderStrong = color(0x333941)
let textPrimary = color(0xE8EAED)
let textSecondary = color(0x9BA3AF)
let textTertiary = color(0x6B7280)
let signal = color(0xC8F751)
let black = color(0x000000)

// MARK: - Drawing helpers

func makeContext(width: Int, height: Int) -> CGContext {
  let space = CGColorSpace(name: CGColorSpace.sRGB)!
  guard let context = CGContext(
    data: nil,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: space,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ) else {
    fatalError("could not create an \(width)x\(height) bitmap context")
  }
  context.setAllowsAntialiasing(true)
  context.setShouldAntialias(true)
  context.clear(CGRect(x: 0, y: 0, width: width, height: height))
  return context
}

func writePNG(_ context: CGContext, to url: URL) {
  guard let image = context.makeImage() else {
    fatalError("could not snapshot \(url.lastPathComponent)")
  }
  do {
    try fileManager.createDirectory(
      at: url.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
  } catch {
    fatalError("could not create \(url.deletingLastPathComponent().path): \(error)")
  }
  guard let destination = CGImageDestinationCreateWithURL(
    url as CFURL,
    UTType.png.identifier as CFString,
    1,
    nil
  ) else {
    fatalError("could not open \(url.path) for PNG output")
  }
  let properties: [CFString: Any] = [
    kCGImagePropertyDPIWidth: 72,
    kCGImagePropertyDPIHeight: 72,
    kCGImagePropertyPNGDictionary: [kCGImagePropertyPNGInterlaceType: 0],
  ]
  CGImageDestinationAddImage(destination, image, properties as CFDictionary)
  guard CGImageDestinationFinalize(destination) else {
    fatalError("could not write \(url.path)")
  }
}

func writeJSON(_ object: Any, to url: URL) {
  do {
    try fileManager.createDirectory(
      at: url.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    let data = try JSONSerialization.data(
      withJSONObject: object,
      options: [.prettyPrinted, .sortedKeys]
    )
    var text = String(decoding: data, as: UTF8.self)
    if !text.hasSuffix("\n") { text += "\n" }
    try text.write(to: url, atomically: true, encoding: .utf8)
  } catch {
    fatalError("could not write \(url.path): \(error)")
  }
}

// The product mark: a pointy-top hexagon with a filled diamond inside. These
// coordinates are the 16x16 grid used by HtkIcon.logo in lib/design/icons.dart.
let hexagon: [(CGFloat, CGFloat)] = [
  (8, 1.5), (14, 5), (14, 11), (8, 14.5), (2, 11), (2, 5),
]
let diamond: [(CGFloat, CGFloat)] = [
  (8, 5.5), (11, 8), (8, 10.5), (5, 8),
]

func polygonPath(
  _ points: [(CGFloat, CGFloat)],
  center: CGPoint,
  scale: CGFloat,
  origin: CGPoint = CGPoint(x: 8, y: 8)
) -> CGPath {
  let path = CGMutablePath()
  for (index, point) in points.enumerated() {
    let mapped = CGPoint(
      x: center.x + (point.0 - origin.x) * scale,
      y: center.y + (point.1 - origin.y) * scale
    )
    if index == 0 {
      path.move(to: mapped)
    } else {
      path.addLine(to: mapped)
    }
  }
  path.closeSubpath()
  return path
}

/// Draws the hexagon + diamond mark centred in `rect`. `width` is the hexagon
/// width (from x=2 to x=14), so callers can size the mark independently of the
/// minimum stroke that keeps it legible at 16 px.
func drawMark(
  in context: CGContext,
  center: CGPoint,
  width: CGFloat,
  fill: CGColor,
  stroke: CGColor,
  strokeWidth: CGFloat
) {
  let scale = width / 12
  let hex = polygonPath(hexagon, center: center, scale: scale)

  context.saveGState()
  context.setStrokeColor(stroke)
  context.setLineWidth(strokeWidth)
  context.setLineCap(.round)
  context.setLineJoin(.round)
  context.addPath(hex)
  context.strokePath()
  context.restoreGState()

  context.saveGState()
  context.setFillColor(fill)
  context.addPath(polygonPath(diamond, center: center, scale: scale))
  context.fillPath()
  context.restoreGState()
}

// MARK: - App icon

func drawAppIcon(size: Int) -> CGContext {
  let side = CGFloat(size)
  let context = makeContext(width: size, height: size)

  // macOS app icons are a rounded square inset from the canvas edge: the
  // 1024 master keeps ~100 px of transparent padding, which is 9.8%.
  let padding = side * 0.098
  let tile = CGRect(
    x: padding,
    y: padding,
    width: side - padding * 2,
    height: side - padding * 2
  )
  let radius = tile.width * 0.2246
  let tilePath = CGPath(
    roundedRect: tile,
    cornerWidth: radius,
    cornerHeight: radius,
    transform: nil
  )

  // A soft contact shadow, skipped for the tiny sizes where it only muddies
  // the pixels.
  if size >= 128 {
    context.saveGState()
    context.setShadow(
      offset: CGSize(width: 0, height: -side * 0.012),
      blur: side * 0.024,
      color: color(0x000000, alpha: 0.42)
    )
    context.setFillColor(canvas)
    context.addPath(tilePath)
    context.fillPath()
    context.restoreGState()
  }

  context.saveGState()
  context.addPath(tilePath)
  context.clip()

  let space = CGColorSpace(name: CGColorSpace.sRGB)!
  let gradient = CGGradient(
    colorsSpace: space,
    colors: [raised, canvas] as CFArray,
    locations: [0, 1]
  )!
  context.drawLinearGradient(
    gradient,
    start: CGPoint(x: 0, y: tile.maxY),
    end: CGPoint(x: 0, y: tile.minY),
    options: []
  )

  // A very low-alpha signal glow gives the flat canvas a little depth without
  // turning the accent into decoration.
  if size >= 64 {
    let glow = CGGradient(
      colorsSpace: space,
      colors: [color(0xC8F751, alpha: 0.10), color(0xC8F751, alpha: 0)] as CFArray,
      locations: [0, 1]
    )!
    context.drawRadialGradient(
      glow,
      startCenter: CGPoint(x: tile.midX, y: tile.midY),
      startRadius: 0,
      endCenter: CGPoint(x: tile.midX, y: tile.midY),
      endRadius: tile.width * 0.42,
      options: []
    )
  }
  context.restoreGState()

  // Hairline tile edge (border.hairline, one pixel at small sizes).
  context.saveGState()
  context.setStrokeColor(color(0x333941, alpha: 0.9))
  context.setLineWidth(max(1, side * 0.0022))
  context.addPath(
    CGPath(
      roundedRect: tile.insetBy(dx: side * 0.001, dy: side * 0.001),
      cornerWidth: radius,
      cornerHeight: radius,
      transform: nil
    )
  )
  context.strokePath()
  context.restoreGState()

  let markWidth = tile.width * 0.54
  let markStroke = max(side * 0.022, markWidth * 0.07)
  drawMark(
    in: context,
    center: CGPoint(x: tile.midX, y: tile.midY),
    width: markWidth,
    fill: signal,
    stroke: signal,
    strokeWidth: markStroke
  )

  return context
}

func writeAppIcons() {
  let sizes = [16, 32, 64, 128, 256, 512, 1024]
  for size in sizes {
    let url = appIconSet.appendingPathComponent("app_icon_\(size).png")
    writePNG(drawAppIcon(size: size), to: url)
    print("wrote \(url.path)")
  }

  let images: [[String: String]] = [
    ["size": "16x16", "idiom": "mac", "filename": "app_icon_16.png", "scale": "1x"],
    ["size": "16x16", "idiom": "mac", "filename": "app_icon_32.png", "scale": "2x"],
    ["size": "32x32", "idiom": "mac", "filename": "app_icon_32.png", "scale": "1x"],
    ["size": "32x32", "idiom": "mac", "filename": "app_icon_64.png", "scale": "2x"],
    ["size": "128x128", "idiom": "mac", "filename": "app_icon_128.png", "scale": "1x"],
    ["size": "128x128", "idiom": "mac", "filename": "app_icon_256.png", "scale": "2x"],
    ["size": "256x256", "idiom": "mac", "filename": "app_icon_256.png", "scale": "1x"],
    ["size": "256x256", "idiom": "mac", "filename": "app_icon_512.png", "scale": "2x"],
    ["size": "512x512", "idiom": "mac", "filename": "app_icon_512.png", "scale": "1x"],
    ["size": "512x512", "idiom": "mac", "filename": "app_icon_1024.png", "scale": "2x"],
  ]
  writeJSON(
    ["images": images, "info": ["version": 1, "author": "xcode"]],
    to: appIconSet.appendingPathComponent("Contents.json")
  )
}

// MARK: - Menu-bar template glyph

func drawStatusGlyph(size: Int) -> CGContext {
  let side = CGFloat(size)
  let context = makeContext(width: size, height: size)
  let scale = side / 16
  // Template images are tinted by AppKit; only the alpha channel matters.
  let ink = color(0x000000, alpha: 1)
  drawMark(
    in: context,
    center: CGPoint(x: side / 2, y: side / 2),
    width: 12.5 * scale,
    fill: ink,
    stroke: ink,
    strokeWidth: max(1.3 * scale, 1)
  )
  return context
}

func writeStatusIcons() {
  let oneX = statusIconSet.appendingPathComponent("StatusIcon.png")
  let twoX = statusIconSet.appendingPathComponent("StatusIcon@2x.png")
  writePNG(drawStatusGlyph(size: 16), to: oneX)
  writePNG(drawStatusGlyph(size: 32), to: twoX)
  print("wrote \(oneX.path)")
  print("wrote \(twoX.path)")

  writeJSON(
    [
      "images": [
        ["filename": "StatusIcon.png", "idiom": "mac", "scale": "1x"],
        ["filename": "StatusIcon@2x.png", "idiom": "mac", "scale": "2x"],
      ],
      "info": ["version": 1, "author": "xcode"],
      "properties": ["template-rendering-intent": "template"],
    ],
    to: statusIconSet.appendingPathComponent("Contents.json")
  )
}

// MARK: - DMG background

func registerInter() {
  let fontURL = desktopDir.appendingPathComponent("assets/fonts/Inter-Medium.ttf")
  guard fileManager.fileExists(atPath: fontURL.path) else {
    print("note: \(fontURL.path) missing; falling back to the system font")
    return
  }
  var error: Unmanaged<CFError>?
  if !CTFontManagerRegisterFontsForURL(fontURL as CFURL, .process, &error) {
    print("note: could not register Inter; falling back to the system font")
  }
}

func typeface(size: CGFloat) -> CTFont {
  let inter = CTFontCreateWithName("Inter-Medium" as CFString, size, nil)
  if (CTFontCopyPostScriptName(inter) as String) == "Inter-Medium" {
    return inter
  }
  return CTFontCreateUIFontForLanguage(.system, size, nil)!
}

func drawText(
  _ text: String,
  in context: CGContext,
  font: CTFont,
  color: CGColor,
  baseline: CGFloat,
  alignment: TextAlignment
) {
  let attributes: [CFString: Any] = [
    kCTFontAttributeName: font,
    kCTForegroundColorAttributeName: color,
  ]
  guard let attributed = CFAttributedStringCreate(
    nil,
    text as CFString,
    attributes as CFDictionary
  ) else { return }
  let line = CTLineCreateWithAttributedString(attributed)
  let width = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
  let x: CGFloat
  switch alignment {
  case .left(let origin): x = origin
  case .center(let center): x = center - width / 2
  case .right(let edge): x = edge - width
  }
  context.textMatrix = .identity
  context.textPosition = CGPoint(x: x, y: baseline)
  CTLineDraw(line, context)
}

enum TextAlignment {
  case left(CGFloat)
  case center(CGFloat)
  case right(CGFloat)
}

let dmgWidth: CGFloat = 640
let dmgHeight: CGFloat = 420

func drawDMGBackground(scale: CGFloat) -> CGContext {
  let pixelWidth = Int(dmgWidth * scale)
  let pixelHeight = Int(dmgHeight * scale)
  let context = makeContext(width: pixelWidth, height: pixelHeight)
  context.scaleBy(x: scale, y: scale)

  // Background canvas.
  context.setFillColor(canvas)
  context.fill(CGRect(x: 0, y: 0, width: dmgWidth, height: dmgHeight))

  let space = CGColorSpace(name: CGColorSpace.sRGB)!
  let wash = CGGradient(
    colorsSpace: space,
    colors: [color(0x0E1014), canvas] as CFArray,
    locations: [0, 1]
  )!
  context.drawLinearGradient(
    wash,
    start: CGPoint(x: 0, y: dmgHeight),
    end: CGPoint(x: 0, y: 0),
    options: []
  )

  // Signal glow behind the icon row.
  let glow = CGGradient(
    colorsSpace: space,
    colors: [color(0xC8F751, alpha: 0.055), color(0xC8F751, alpha: 0)] as CFArray,
    locations: [0, 1]
  )!
  context.drawRadialGradient(
    glow,
    startCenter: CGPoint(x: dmgWidth / 2, y: dmgHeight - 196),
    startRadius: 0,
    endCenter: CGPoint(x: dmgWidth / 2, y: dmgHeight - 196),
    endRadius: 230,
    options: []
  )

  // Header: brand mark + wordmark, tagline on the right, hairline below.
  drawMark(
    in: context,
    center: CGPoint(x: 43, y: dmgHeight - 40),
    width: 18,
    fill: signal,
    stroke: signal,
    strokeWidth: 1.8
  )
  drawText(
    "HTK",
    in: context,
    font: typeface(size: 14),
    color: textPrimary,
    baseline: dmgHeight - 44,
    alignment: .left(60)
  )
  drawText(
    "HTTP/TLS debugging proxy",
    in: context,
    font: typeface(size: 11),
    color: textTertiary,
    baseline: dmgHeight - 43,
    alignment: .right(dmgWidth - 32)
  )

  context.setStrokeColor(color(0x24282F, alpha: 0.95))
  context.setLineWidth(1)
  context.move(to: CGPoint(x: 32, y: dmgHeight - 68))
  context.addLine(to: CGPoint(x: dmgWidth - 32, y: dmgHeight - 68))
  context.strokePath()

  // Icon row cue: the app icon sits at x=150 and /Applications at x=490 in
  // the Finder layout below; the arrow and copy line up with that row.
  let arrowY = dmgHeight - 196
  context.setStrokeColor(signal)
  context.setLineWidth(2)
  context.setLineCap(.round)
  context.setLineJoin(.round)
  context.move(to: CGPoint(x: 254, y: arrowY))
  context.addLine(to: CGPoint(x: 386, y: arrowY))
  context.strokePath()
  context.move(to: CGPoint(x: 374, y: arrowY + 7))
  context.addLine(to: CGPoint(x: 386, y: arrowY))
  context.addLine(to: CGPoint(x: 374, y: arrowY - 7))
  context.strokePath()

  drawText(
    "Drag HTK to Applications",
    in: context,
    font: typeface(size: 15),
    color: textSecondary,
    baseline: dmgHeight - 288,
    alignment: .center(dmgWidth / 2)
  )
  drawText(
    "then open it from Applications",
    in: context,
    font: typeface(size: 11),
    color: textTertiary,
    baseline: dmgHeight - 310,
    alignment: .center(dmgWidth / 2)
  )

  // Bottom hairline and an honest first-launch note for ad-hoc builds.
  context.setStrokeColor(color(0x24282F, alpha: 0.95))
  context.setLineWidth(1)
  context.move(to: CGPoint(x: 32, y: 56))
  context.addLine(to: CGPoint(x: dmgWidth - 32, y: 56))
  context.strokePath()

  drawText(
    "First launch blocked? Right-click the app and choose Open.",
    in: context,
    font: typeface(size: 10),
    color: textTertiary,
    baseline: 36,
    alignment: .center(dmgWidth / 2)
  )

  return context
}

func writeDMGBackground() {
  let oneX = dmgDir.appendingPathComponent("background.png")
  let twoX = dmgDir.appendingPathComponent("background@2x.png")
  writePNG(drawDMGBackground(scale: 1), to: oneX)
  writePNG(drawDMGBackground(scale: 2), to: twoX)
  print("wrote \(oneX.path)")
  print("wrote \(twoX.path)")
}

// MARK: - Main

registerInter()

if generateIcons {
  writeAppIcons()
  writeStatusIcons()
}
if generateDmg {
  writeDMGBackground()
}

print("brand assets generated under \(desktopDir.path)")
