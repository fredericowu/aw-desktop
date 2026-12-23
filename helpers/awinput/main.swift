// AWInput: the macOS permission holder for AW Desktop (Accessibility + Screen & System Audio Recording).
//
// Why a separate signed app: TCC grants attach to the code identity of the process that uses them. AW Desktop
// starts this helper through LaunchServices (never spawn), so the grants belong to this bundle id, signed with the
// same Developer ID team as AW Desktop, and survive updates because the designated requirement has no cdhash.
//
// Security shape (card 43e5bf3b): on demand only (exits when idle), a Unix socket in a 0700 directory, every peer
// is verified by code signature (audit token) against AW Desktop's requirement, a fixed verb allowlist, no script
// or command input of any kind, and nothing from a request is ever logged.
import Cocoa
import ApplicationServices
import CoreGraphics
import Security
import ScreenCaptureKit
import Darwin

let clientRequirement = "identifier \"com.fredericowu.awdesktop\" and anchor apple generic and certificate leaf[subject.OU] = \"WX89ETH2Z3\""
let idleSeconds: TimeInterval = 120
let maxRequestBytes = 512
let panes: [String: String] = [
    "accessibility": "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    "screen": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
]

func logLine(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }

var lastActivity = Date()
let activityLock = NSLock()
func touch() { activityLock.lock(); lastActivity = Date(); activityLock.unlock() }

func status() -> [String: String] {
    return [
        "accessibility": AXIsProcessTrusted() ? "granted" : "missing",
        "screen": CGPreflightScreenCaptureAccess() ? "granted" : "missing",
    ]
}

func openPane(_ perm: String) {
    if let s = panes[perm], let url = URL(string: s) { NSWorkspace.shared.open(url) }
}

/// First request per permission shows the system prompt (the only way to get one); later requests open the
/// matching pane, because macOS does not repeat a prompt the user already answered. Never reports "granted".
func requestAccess(_ perm: String) -> String {
    let key = "prompted." + perm
    let defaults = UserDefaults.standard
    let granted = status()[perm] == "granted"
    if !granted && !defaults.bool(forKey: key) {
        defaults.set(true, forKey: key)
        if perm == "accessibility" {
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt" as CFString: true] as CFDictionary)
        } else {
            _ = CGRequestScreenCaptureAccess()
        }
        return "prompted"
    }
    openPane(perm)
    return "opened_settings"
}

func selftest(_ perm: String) -> String {
    if perm == "accessibility" {
        guard AXIsProcessTrusted() else { return "missing" }
        // A mouse-moved event to where the pointer already is: proves event creation and posting, changes nothing.
        let here = CGEvent(source: nil)?.location ?? .zero
        guard let ev = CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: .mouseMoved, mouseCursorPosition: here, mouseButton: .left) else { return "failed" }
        ev.post(tap: .cghidEventTap)
        return "ok"
    }
    guard CGPreflightScreenCaptureAccess() else { return "missing" }
    guard #available(macOS 14.0, *) else { return "ok" }
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            if let d = content.displays.first {
                let cfg = SCStreamConfiguration()
                cfg.width = 16
                cfg.height = 16
                _ = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: d, excludingWindows: []), configuration: cfg)
                ok = true
            }
        } catch {}
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 10)
    return ok ? "ok" : "failed"
}

/// True only when the peer process is AW Desktop, signed by our team. The audit token identifies the process
/// itself (a pid can be recycled), and the requirement is checked against its live code signature.
func peerIsAWDesktop(_ fd: Int32) -> Bool {
    var token = audit_token_t()
    var len = socklen_t(MemoryLayout<audit_token_t>.size)
    // SOL_LOCAL = 0, LOCAL_PEERTOKEN = 0x006
    guard getsockopt(fd, 0, 0x006, &token, &len) == 0 else { return false }
    let data = Data(bytes: &token, count: MemoryLayout<audit_token_t>.size) as CFData
    var guest: SecCode?
    guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributeAudit: data] as CFDictionary, [], &guest) == errSecSuccess, let code = guest else { return false }
    var req: SecRequirement?
    guard SecRequirementCreateWithString(clientRequirement as CFString, [], &req) == errSecSuccess, let requirement = req else { return false }
    return SecCodeCheckValidity(code, [], requirement) == errSecSuccess
}

func send(_ fd: Int32, _ obj: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: obj) else { return }
    data.append(10)
    _ = data.withUnsafeBytes { write(fd, $0.baseAddress, data.count) }
}

func readLine(_ fd: Int32) -> Data? {
    var buf = [UInt8]()
    var byte: UInt8 = 0
    while buf.count <= maxRequestBytes {
        let n = read(fd, &byte, 1)
        if n <= 0 { return nil }
        if byte == 10 { return Data(buf) }
        buf.append(byte)
    }
    return nil
}

func handle(_ fd: Int32) {
    defer { close(fd) }
    var tv = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    // Authenticate before reading a single byte of the request.
    guard peerIsAWDesktop(fd) else { send(fd, ["ok": false, "error": "unauthorized"]); logLine("rejected: unauthorized peer"); return }
    guard let line = readLine(fd),
          let obj = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
          let verb = obj["verb"] as? String else { send(fd, ["ok": false, "error": "bad_request"]); return }
    let perm = obj["permission"] as? String
    let validPerm = perm == "accessibility" || perm == "screen"
    switch verb {
    case "status":
        var r: [String: Any] = status()
        r["ok"] = true
        send(fd, r)
    case "request":
        guard validPerm, let p = perm else { send(fd, ["ok": false, "error": "bad_request"]); return }
        let result = DispatchQueue.main.sync { requestAccess(p) }
        send(fd, ["ok": true, "result": result])
    case "selftest":
        guard validPerm, let p = perm else { send(fd, ["ok": false, "error": "bad_request"]); return }
        send(fd, ["ok": true, "result": selftest(p)])
    default:
        send(fd, ["ok": false, "error": "unknown_verb"])
    }
    logLine("served verb=\(verb)")
}

func serve(_ path: String) -> Bool {
    let dir = (path as NSString).deletingLastPathComponent
    var st = stat()
    // The directory must be ours and private, or another local user could swap the socket.
    guard stat(dir, &st) == 0, st.st_uid == getuid(), (st.st_mode & 0o077) == 0 else { logLine("socket dir not private"); return false }
    unlink(path)
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { logLine("socket path too long"); return false }
    withUnsafeMutableBytes(of: &addr.sun_path) { p in for (i, b) in bytes.enumerated() { p[i] = b }; p[bytes.count] = 0 }
    let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    guard bound == 0 else { return false }
    chmod(path, 0o600)
    guard listen(fd, 4) == 0 else { return false }
    DispatchQueue.global().async {
        while true {
            let c = accept(fd, nil, nil)
            if c < 0 { continue }
            touch()
            DispatchQueue.global().async { handle(c) }
        }
    }
    return true
}

var socketPath: String?
let args = CommandLine.arguments
if let i = args.firstIndex(of: "--socket"), i + 1 < args.count { socketPath = args[i + 1] }
guard let sp = socketPath, serve(sp) else { logLine("usage: AWInput --socket <path in a private directory>"); exit(2) }

// On demand only: leave when nobody has asked for anything for a while.
Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { _ in
    activityLock.lock(); let idle = Date().timeIntervalSince(lastActivity); activityLock.unlock()
    if idle > idleSeconds { unlink(sp); exit(0) }
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.run()
