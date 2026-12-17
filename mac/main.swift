// Orchestrator.app: a small window around the local Orchestrator server.
// It starts `node server.js` on a free port, shows it in a WebKit window,
// and stops the server (and any running agents) when you quit.
// Built by build-app.sh with swiftc; no Xcode project needed.

import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    var window: NSWindow!
    var webView: WKWebView!
    var server: Process?
    var stdinPipe: Pipe?
    var serverURL: URL?
    var outputBuffer = ""
    var logHandle: FileHandle?

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "pickFolder")
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 800),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Orchestrator"
        window.contentView = webView
        window.minSize = NSSize(width: 820, height: 520)
        window.setFrameAutosaveName("OrchestratorMain")
        if !window.setFrameUsingName("OrchestratorMain") { window.center() }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        showMessage("Starting…")
        startServer()
    }

    // MARK: server

    func resource(_ name: String) -> String? {
        guard let p = Bundle.main.path(forResource: name, ofType: nil) else { return nil }
        return (try? String(contentsOfFile: p, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func startServer() {
        guard let serverDir = Bundle.main.resourcePath.map({ $0 + "/server" }),
              FileManager.default.fileExists(atPath: serverDir + "/server.js") else {
            showMessage("The app is missing its server files. Run build-app.sh again."); return
        }
        let bundledNode = Bundle.main.resourceURL?.appendingPathComponent("runtime/node").path
        let nodePath = [bundledNode, resource("node-path.txt"), "/opt/homebrew/bin/node", "/usr/local/bin/node"]
            .compactMap { $0 }
            .first { FileManager.default.isExecutableFile(atPath: $0) }
        guard let nodePath else {
            showMessage("Could not find Node.js. Reinstall Orchestrator from the disk image or run build-app.sh with Node installed."); return
        }

        let p = Process()
        p.executableURL = URL(fileURLWithPath: nodePath)
        p.arguments = [serverDir + "/server.js", "--exit-with-stdin"]
        p.currentDirectoryURL = URL(fileURLWithPath: NSHomeDirectory())
        var env = ProcessInfo.processInfo.environment
        if let savedPath = resource("shell-path.txt"), !savedPath.isEmpty { env["PATH"] = savedPath }
        p.environment = env

        let logDir = env["ORCH_HOME"] ?? NSHomeDirectory() + "/.orchestrator"
        try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        let logPath = logDir + "/app.log"
        FileManager.default.createFile(atPath: logPath, contents: nil)
        logHandle = FileHandle(forWritingAtPath: logPath)

        let out = Pipe(), inp = Pipe()
        p.standardOutput = out
        p.standardError = out
        p.standardInput = inp   // the server quits when this pipe closes, even if the app crashes
        stdinPipe = inp

        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let data = h.availableData
            guard !data.isEmpty, let self = self else { return }
            DispatchQueue.main.async {
                self.logHandle?.write(data)
                guard self.serverURL == nil else { return }
                self.outputBuffer += String(decoding: data, as: UTF8.self)
                while let newline = self.outputBuffer.firstIndex(of: "\n") {
                    let line = self.outputBuffer[..<newline]
                    self.outputBuffer.removeSubrange(...newline)
                    if line.hasPrefix("ORCH_READY "), let url = URL(string: String(line.dropFirst("ORCH_READY ".count))) {
                        self.serverURL = url
                        self.outputBuffer = ""
                        self.webView.load(URLRequest(url: url))
                        break
                    }
                }
            }
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async {
                guard let self = self, !self.quitting else { return }
                self.showMessage("The Orchestrator server stopped (code \(proc.terminationStatus)). Details are in \(logPath). Quit and reopen the app to restart it.")
            }
        }
        do { try p.run(); server = p }
        catch { showMessage("Could not start the server: \(error.localizedDescription)") }
    }

    var quitting = false
    func applicationWillTerminate(_ notification: Notification) {
        quitting = true
        guard let p = server, p.isRunning else { return }
        p.terminate()  // SIGTERM: the server stops running agents and saves its state
        let deadline = Date().addingTimeInterval(4)
        while p.isRunning && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        try? stdinPipe?.fileHandleForWriting.close()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func showMessage(_ text: String) {
        let safe = text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
        webView.loadHTMLString("""
        <html><body style="font:14px -apple-system;color:#6e6e73;display:flex;height:100vh;margin:0;align-items:center;justify-content:center;text-align:center;padding:40px">
        <div style="max-width:480px">\(safe)</div></body></html>
        """, baseURL: nil)
    }

    // MARK: links and native folder picker

    func isLocal(_ url: URL) -> Bool {
        guard let s = serverURL else { return false }
        return url.host == s.host && url.port == s.port
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        if url.scheme == "about" || isLocal(url) { return decisionHandler(.allow) }
        if url.scheme == "https" || url.scheme == "http" { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    // target="_blank" links (like a pull request) open in your normal browser
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, url.scheme == "https" || url.scheme == "http" { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert(); a.messageText = message; a.runModal(); completionHandler()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "pickFolder" else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Add"
        panel.message = "Choose a folder that holds a git repository"
        panel.beginSheetModal(for: window) { [weak self] resp in
            guard resp == .OK, let path = panel.url?.path,
                  let data = try? JSONSerialization.data(withJSONObject: [path]),
                  let json = String(data: data, encoding: .utf8) else { return }
            self?.webView.evaluateJavaScript("window.orchFolderPicked(\(json)[0])", completionHandler: nil)
        }
    }

    // MARK: menu (gives the window Quit, Copy/Paste, Reload and full screen)

    func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Orchestrator", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Orchestrator", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Orchestrator", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit

        let viewItem = NSMenuItem(); main.addItem(viewItem)
        let view = NSMenu(title: "View")
        view.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r")
        view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f").keyEquivalentModifierMask = [.command, .control]
        viewItem.submenu = view

        let winItem = NSMenuItem(); main.addItem(winItem)
        let win = NSMenu(title: "Window")
        win.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = win
        NSApp.windowsMenu = win

        NSApp.mainMenu = main
    }

    @objc func reload() {
        if let url = serverURL { webView.load(URLRequest(url: url)) }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
