// Two small windows whose content keeps changing, for shared-broker.mjs. Prints their window ids.
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let views = (0..<2).map { index -> NSTextField in
    let window = NSWindow(contentRect: NSRect(x: 80 + index * 340, y: 80, width: 320, height: 240),
                          styleMask: [.titled], backing: .buffered, defer: false)
    window.title = "capture-helper e2e \(index + 1)"
    let label = NSTextField(labelWithString: "")
    label.font = .monospacedDigitSystemFont(ofSize: 48, weight: .regular)
    label.frame = NSRect(x: 20, y: 80, width: 280, height: 80)
    window.contentView?.addSubview(label)
    window.orderFrontRegardless()
    print(window.windowNumber)
    return label
}
fflush(stdout)
var tick = 0
Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { _ in
    tick += 1
    views.forEach { $0.stringValue = "\(tick)" }
}
// Never outlive an aborted check.
DispatchQueue.main.asyncAfter(deadline: .now() + 90) { exit(0) }
app.run()
