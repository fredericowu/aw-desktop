// Posts one real left click at screen point (x, y) through the HID event tap, the same path a physical mouse takes, so the
// click goes through the window server's own hit-testing (z-order of the banner view vs the page) instead of CDP.
// Usage: nativeClick move <x> <y>   (pointer only, no button)
//        nativeClick click <x> <y>  (pointer, then press and release at the same point)
import CoreGraphics
import Foundation

let args = CommandLine.arguments
guard args.count == 4, ["move", "click"].contains(args[1]), let x = Double(args[2]), let y = Double(args[3]) else {
  FileHandle.standardError.write("usage: nativeClick <move|click> <x> <y>\n".data(using: .utf8)!)
  exit(2)
}
let p = CGPoint(x: x, y: y)
func post(_ type: CGEventType) {
  guard let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: .left) else {
    FileHandle.standardError.write("CGEvent create failed\n".data(using: .utf8)!)
    exit(3)
  }
  e.post(tap: .cghidEventTap)
}
post(.mouseMoved)
if args[1] == "click" {
  usleep(250_000)
  post(.leftMouseDown)
  usleep(80_000)
  post(.leftMouseUp)
}
