import SwiftUI
import WebKit

/// The PhoneBox panel (the same HTML/JS the Android app ships) in a WKWebView.
///
/// The page is served from the app bundle under a private `phonebox://localhost/www/…` origin, so it behaves
/// like a normal web page (modules, localStorage) while no file URL APIs exist. `/agent/*` requests never leave
/// the app as WebView requests: images go through the scheme handler and `fetch()` through the message bridge,
/// and both use the native AgentClient, which adds the Bearer token and pins the certificate.
struct PanelView: UIViewRepresentable {
    let computer: PairedComputer
    /// The other paired computers, asked when this one stops answering.
    let others: [PairedComputer]
    /// The user's own pick when this is another computer: asked now and then, and returned to once it answers.
    let preferred: PairedComputer?
    let usb: USBLink
    let onSwitch: @MainActor (_ from: String, _ to: PairedComputer) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(computer: computer, others: others, preferred: preferred, usb: usb, onSwitch: onSwitch)
    }

    func makeUIView(context: Context) -> WKWebView {
        context.coordinator.makeWebView()
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        coordinator.shutdown()
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        private let client: AgentClient
        private let usb: USBLink
        private let schemeHandler: PanelSchemeHandler
        private let proxyHandler: PanelProxyHandler
        private let bridgeKey: String
        private var webView: WKWebView?
        private var loaded = false
        private var resumeObserver: NSObjectProtocol?
        private var powerObservers: [NSObjectProtocol] = []
        private let voice = VoiceEngine()
        private var lastChargingAt = Date.distantPast
        private var powerTimer: Timer?
        private var charging = true

        init(
            computer: PairedComputer,
            others: [PairedComputer],
            preferred: PairedComputer?,
            usb: USBLink,
            onSwitch: @escaping @MainActor (_ from: String, _ to: PairedComputer) -> Void
        ) {
            let client = AgentClient(computer: computer, others: others, preferred: preferred, onSwitch: onSwitch)
            let key = UUID().uuidString
            self.client = client
            self.usb = usb
            self.schemeHandler = PanelSchemeHandler(client: client)
            self.proxyHandler = PanelProxyHandler(client: client, bridgeKey: key)
            self.bridgeKey = key
            super.init()
            // iOS suspends the app in the background: failures before and after that are not one outage
            resumeObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
            ) { [weak client] _ in client?.appResumed() }
        }

        func makeWebView() -> WKWebView {
            if let webView { return webView }

            let configuration = WKWebViewConfiguration()
            configuration.setURLSchemeHandler(schemeHandler, forURLScheme: PanelSchemeHandler.scheme)
            configuration.websiteDataStore = .default()
            configuration.allowsInlineMediaPlayback = true
            configuration.mediaTypesRequiringUserActionForPlayback = []
            configuration.defaultWebpagePreferences.allowsContentJavaScript = true

            let controller = configuration.userContentController
            let shim = Self.panelShim(bridgeKey: bridgeKey)
            controller.addUserScript(WKUserScript(source: shim, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            let languages = Self.languagesJSON()
            controller.addUserScript(WKUserScript(
                source: "window.__phoneboxLanguages = \(languages); window.__phoneboxIOS = true;",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
            controller.addScriptMessageHandler(proxyHandler, contentWorld: .page, name: PanelProxyHandler.messageName)
            controller.add(OptionsHandler(), contentWorld: .page, name: OptionsHandler.messageName)
            controller.addScriptMessageHandler(HAHandler(), contentWorld: .page, name: HAHandler.messageName)
            controller.add(VoiceHandler(voice), contentWorld: .page, name: VoiceHandler.messageName)
            voice.onEvent = { [weak self] event in self?.pushVoice(event) }

            let webView = WKWebView(frame: .zero, configuration: configuration)
            webView.navigationDelegate = self
            webView.uiDelegate = self
            webView.isOpaque = false
            webView.backgroundColor = .black
            webView.scrollView.backgroundColor = .black
            webView.scrollView.bounces = false
            webView.scrollView.contentInsetAdjustmentBehavior = .never
            webView.allowsBackForwardNavigationGestures = false
            webView.allowsLinkPreview = false

            self.webView = webView
            startPower()
            usb.start()
            load(webView)
            return webView
        }

        private func load(_ webView: WKWebView) {
            guard !loaded else { return }
            loaded = true
            guard let url = URL(string: "\(PanelSchemeHandler.scheme)://\(PanelSchemeHandler.host)/www/index.html") else { return }
            webView.load(URLRequest(url: url))
        }

        func shutdown() {
            if let resumeObserver { NotificationCenter.default.removeObserver(resumeObserver) }
            powerObservers.forEach { NotificationCenter.default.removeObserver($0) }
            powerTimer?.invalidate()
            powerTimer = nil
            UIApplication.shared.isIdleTimerDisabled = false
            powerObservers = []
            resumeObserver = nil
            usb.stop()
            client.invalidate()
            webView?.stopLoading()
            webView?.configuration.userContentController.removeScriptMessageHandler(forName: PanelProxyHandler.messageName)
            webView?.configuration.userContentController.removeScriptMessageHandler(forName: OptionsHandler.messageName, contentWorld: .page)
            webView?.configuration.userContentController.removeScriptMessageHandler(forName: HAHandler.messageName, contentWorld: .page)
            webView?.configuration.userContentController.removeScriptMessageHandler(forName: VoiceHandler.messageName, contentWorld: .page)
            voice.shutdown()
            webView?.navigationDelegate = nil
            webView?.uiDelegate = nil
            webView = nil
        }

        private static func panelShim(bridgeKey: String) -> String {
            let source: String
            if let url = Bundle.main.url(forResource: "PanelShim", withExtension: "js"),
               let text = try? String(contentsOf: url, encoding: .utf8) {
                source = text
            } else {
                source = ""
            }
            let quotedKey = bridgeKey.replacingOccurrences(of: "'", with: "")
            return "window.__phoneboxBridgeKey = '\(quotedKey)';\n" + source
        }

        private static func languagesJSON() -> String {
            let data = (try? JSONSerialization.data(withJSONObject: Locale.preferredLanguages)) ?? Data("[]".utf8)
            return String(data: data, encoding: .utf8) ?? "[]"
        }

        // The panel's eco mode: tell it when the phone is unplugged (and Low Power Mode), so it can do less.
        private func pushPower() {
            let d = UIDevice.current
            let charging = isCharging()
            let level = d.batteryLevel < 0 ? -1 : Int(d.batteryLevel * 100)
            let low = ProcessInfo.processInfo.isLowPowerModeEnabled
            webView?.evaluateJavaScript("window.__pbPower&&window.__pbPower(\(charging),\(level),\(low))")
            pushStay()
            self.charging = charging
            updateVoice()
            applyIdleTimer()
        }

        /// Plugged in. "Optimized charging" holds the battery near 80% and can report "unplugged" while the cable is
        /// still in: just after charging, at 78% or more, that still counts as plugged in (for 20 minutes at a time).
        private func isCharging() -> Bool {
            let d = UIDevice.current
            if d.batteryState == .charging || d.batteryState == .full { lastChargingAt = Date(); return true }
            return d.batteryLevel >= 0.78 && Date().timeIntervalSince(lastChargingAt) < 20 * 60
        }

        /// "Stay awake while charging": the phone does not auto-lock (its lock-screen clock) while it charges.
        private func applyIdleTimer() {
            UIApplication.shared.isIdleTimerDisabled = charging && UserDefaults.standard.bool(forKey: "stayAwakeCharging")
        }

        /// "Hey Jarvis" listens only while the phone charges (and the app is open); the mic button works anyway.
        private func updateVoice() {
            let on = UserDefaults.standard.bool(forKey: "heyJarvis") && charging && UIApplication.shared.applicationState == .active
            voice.setWakeEnabled(on)
        }

        private func pushVoice(_ event: [String: Any]) {
            guard let data = try? JSONSerialization.data(withJSONObject: event), let json = String(data: data, encoding: .utf8) else { return }
            webView?.evaluateJavaScript("window.__pbVoice&&window.__pbVoice(" + json + ")")
        }

        private func pushStay() {
            let on = UserDefaults.standard.bool(forKey: "stayAwakeCharging")
            webView?.evaluateJavaScript("window.__pbSetStay&&window.__pbSetStay(\(on))")
        }

        private func startPower() {
            UIDevice.current.isBatteryMonitoringEnabled = true
            powerTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in self?.pushPower() } // a smart-charging pause ends without any notification
            let names: [Notification.Name] = [UIDevice.batteryStateDidChangeNotification, UIDevice.batteryLevelDidChangeNotification, .NSProcessInfoPowerStateDidChange]
            powerObservers = [NotificationCenter.default.addObserver(forName: .phoneboxStayAwakeChanged, object: nil, queue: .main) { [weak self] _ in self?.pushPower() },
                              NotificationCenter.default.addObserver(forName: .phoneboxVoiceChanged, object: nil, queue: .main) { [weak self] _ in self?.updateVoice() },
                              NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.updateVoice() },
                              NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.voice.setWakeEnabled(false) }]
            powerObservers += names.map { name in
                NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.pushPower() }
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { pushPower() }

        /// A private LAN address (192.168/16, 10/8, 172.16/12), a Tailscale one (100.64/10), localhost or a .local name.
        private static func isHomeNetworkHost(_ host: String?) -> Bool {
            guard let host else { return false }
            if host == "localhost" || host.hasSuffix(".local") { return true }
            let p = host.split(separator: ".").compactMap { Int($0) }
            guard p.count == 4 else { return false }
            return p[0] == 10 || (p[0] == 192 && p[1] == 168) || (p[0] == 172 && (16...31).contains(p[1])) || (p[0] == 100 && (64...127).contains(p[1]))
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if url.scheme == PanelSchemeHandler.scheme, url.host == PanelSchemeHandler.host {
                decisionHandler(.allow)
                return
            }
            if url.absoluteString == "about:srcdoc", navigationAction.targetFrame?.isMainFrame == false {
                decisionHandler(.allow)
                return
            }
            // a frame (not the page itself) to a device on the home network or Tailscale: the PC screen viewer
            if navigationAction.targetFrame?.isMainFrame == false, ["http", "https"].contains(url.scheme ?? ""), Self.isHomeNetworkHost(url.host) {
                decisionHandler(.allow)
                return
            }
            // Links the panel opens (widget shortcuts, Steam pages, …) belong to the system browser; the panel
            // itself stays on its own origin.
            if navigationAction.navigationType == .linkActivated {
                UIApplication.shared.open(url)
            }
            decisionHandler(.cancel)
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url { UIApplication.shared.open(url) }
            return nil
        }
    }
}

extension Notification.Name {
    static let phoneboxOpenOptions = Notification.Name("phoneboxOpenOptions")
    static let phoneboxStayAwakeChanged = Notification.Name("phoneboxStayAwakeChanged")
    static let phoneboxVoiceChanged = Notification.Name("phoneboxVoiceChanged")
}

/// The panel's "Computers & settings" button (in the All pages view) asks the app to open the options sheet.
/// Main frame only, so a sandboxed Custom HTML widget cannot trigger it.
final class OptionsHandler: NSObject, WKScriptMessageHandler {
    static let messageName = "phoneboxOptions"

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame else { return }
        NotificationCenter.default.post(name: .phoneboxOpenOptions, object: nil)
    }
}
