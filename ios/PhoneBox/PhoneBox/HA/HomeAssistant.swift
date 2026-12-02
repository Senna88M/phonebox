import SwiftUI
import WebKit
import Security
import CryptoKit

// Standalone Home Assistant link: the panel talks to HA directly over the LAN, so lights and media keep working
// with the PC off. The token never reaches the page: it lives in the Keychain and is added here, like the agent token.

struct HAConfig: Codable, Equatable {
    var host: String   // address on the LAN, e.g. 192.168.1.23
    var port: Int      // 8123
    var name: String   // the name HA's certificate was issued for (the IP is not in it)
    var pin: String    // SHA-256 of the leaf certificate: fallback when the system cannot validate the chain
    var token: String  // long-lived access token
    var alt: [String]? = nil  // other addresses of the same Home Assistant (Tailscale), tried when the first does not answer
}

extension Notification.Name {
    static let phoneboxHAChanged = Notification.Name("phoneboxHAChanged")
}

enum HAStore {
    private static let service = "net.oxog.phonebox.ios"
    private static let account = "home-assistant"
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    static func load() -> HAConfig? {
        var q = query
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(HAConfig.self, from: data)
    }

    static func save(_ config: HAConfig) {
        guard let data = try? JSONEncoder().encode(config) else { return }
        SecItemDelete(query as CFDictionary)
        var add = query
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }

    static func remove() { SecItemDelete(query as CFDictionary) }

    private static let workedKey = "ha.lastGoodHost"

    /// The addresses to try, best first: the one that worked last, then the paired one, the setup code's `alt` list and the
    /// build's PBHAFallbackHosts (Tailscale), so Home Assistant is reached at home and away.
    static func hosts(_ c: HAConfig) -> [String] {
        let build = (Bundle.main.object(forInfoDictionaryKey: "PBHAFallbackHosts") as? String ?? "")
            .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        var all: [String] = []
        for h in [c.host] + (c.alt ?? []) + build where !h.isEmpty && !all.contains(h) { all.append(h) }
        if let last = UserDefaults.standard.string(forKey: workedKey), let i = all.firstIndex(of: last) { all.insert(all.remove(at: i), at: 0) }
        return all
    }

    static func noteWorked(_ host: String) { UserDefaults.standard.set(host, forKey: workedKey) }

    /// phoneboxha://setup?host=…&port=…&name=…&pin=…&token=…
    static func parse(_ text: String) -> HAConfig? {
        guard let url = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), url.scheme == "phoneboxha" else { return nil }
        func v(_ k: String) -> String? { url.queryItems?.first { $0.name == k }?.value }
        guard let host = v("host"), let name = v("name"), let token = v("token"), !token.isEmpty else { return nil }
        let alt = (v("alt") ?? "").split(separator: ",").map(String.init)
        return HAConfig(host: host, port: Int(v("port") ?? "") ?? 8123, name: name, pin: v("pin") ?? "", token: token, alt: alt.isEmpty ? nil : alt)
    }
}

/// HA's certificate is valid for its DuckDNS name, not for the LAN address the phone connects to. Check it for that
/// name; failing that (an old iOS root store), accept only the exact certificate pinned at setup.
final class HATrust: NSObject, URLSessionDelegate {
    private let config: HAConfig
    init(_ config: HAConfig) { self.config = config }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, config.name as CFString))
        var ok = SecTrustEvaluateWithError(trust, nil)
        if !ok, !config.pin.isEmpty, let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first {
            let der = SecCertificateCopyData(leaf) as Data
            ok = SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined() == config.pin.lowercased()
        }
        completionHandler(ok ? .useCredential : .cancelAuthenticationChallenge, ok ? URLCredential(trust: trust) : nil)
    }
}

/// The panel's only way to HA: a small allow-list of read and service calls, main frame only.
final class HAHandler: NSObject, WKScriptMessageHandlerWithReply {
    static let messageName = "phoneboxHA"
    private static let allowed = try! NSRegularExpression(
        pattern: #"^/api/(states(/[a-z_]+\.[a-z0-9_]+)?|template|media_player_proxy/media_player\.[a-z0-9_]+|image_proxy/image\.[a-z0-9_]+|services/((light|media_player|climate|button|switch|scene|script|automation|input_boolean|input_datetime|input_number|input_select|input_text)/[a-z_]+|homeassistant/update_entity))(\?[A-Za-z0-9=&_%.\-]*)?$"#
    )
    private var session: URLSession?
    private var sessionConfig: HAConfig?

    private func client(for config: HAConfig) -> URLSession {
        if let session, sessionConfig == config { return session }
        session?.invalidateAndCancel()
        let made = URLSession(configuration: .ephemeral, delegate: HATrust(config), delegateQueue: nil)
        session = made
        sessionConfig = config
        return made
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any] else { replyHandler(nil, "denied"); return }
        let config = HAStore.load()
        if (body["op"] as? String) == "status" { replyHandler(["configured": config != nil], nil); return }
        guard let config else { replyHandler(nil, "not-configured"); return }
        guard let path = body["p"] as? String,
              Self.allowed.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)) != nil else { replyHandler(nil, "bad-path"); return }

        let hosts = HAStore.hosts(config)
        let binary = (body["bin"] as? Bool) == true
        // try each address in turn: a quick 4 s for all but the last, so being away from home costs one short wait, not a stall
        func attempt(_ i: Int) {
            let last = i + 1 >= hosts.count
            guard let url = URL(string: "https://\(hosts[i]):\(config.port)\(path)") else { replyHandler(nil, "bad-path"); return }
            var request = URLRequest(url: url, timeoutInterval: last ? 8 : 4)
            request.httpMethod = (body["m"] as? String) == "POST" ? "POST" : "GET"
            request.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
            if let text = body["b"] as? String {
                request.httpBody = Data(text.utf8)
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            client(for: config).dataTask(with: request) { data, response, error in
                guard let http = response as? HTTPURLResponse, let data else {
                    if last { replyHandler(nil, error?.localizedDescription ?? "no-response") } else { attempt(i + 1) }
                    return
                }
                HAStore.noteWorked(hosts[i])
                if binary {
                    replyHandler(["status": http.statusCode, "type": http.value(forHTTPHeaderField: "Content-Type") ?? "", "base64": data.base64EncodedString()], nil)
                } else {
                    replyHandler(["status": http.statusCode, "body": String(decoding: data, as: UTF8.self)], nil)
                }
            }.resume()
        }
        attempt(0)
    }
}

/// The options sheet's Home Assistant section: set up by scanning the code the PC shows (the token never has to be typed).
struct HASetupSection: View {
    @State private var config = HAStore.load()
    @State private var message: String?

    var body: some View {
        Section {
            if let config {
                Label("Connected to \(config.host)", systemImage: "house.fill")
                Button("Scan a new setup code") { presentScanner() }
                Button("Paste a setup link") { paste() }
                Button("Remove Home Assistant", role: .destructive) {
                    HAStore.remove()
                    self.config = nil
                }
            } else {
                Button { presentScanner() } label: { Label("Set up from QR code", systemImage: "qrcode.viewfinder") }
                Button("Paste a setup link") { paste() }
            }
            if let message { Text(message).font(.caption).foregroundStyle(.orange) }
        } header: {
            Text("Home Assistant")
        } footer: {
            Text("Lights and media talk to Home Assistant directly on your network (or over Tailscale), so they keep working with the PC off. The access token is stored in the iOS Keychain and never reaches the panel page. You can also point the iPhone's own Camera app at the setup QR: it opens PhoneBox and sets this up.")
        }
        .onReceive(NotificationCenter.default.publisher(for: .phoneboxHAChanged)) { _ in config = HAStore.load(); message = nil }
    }

    @discardableResult
    private func apply(_ text: String) -> Bool {
        if let parsed = HAStore.parse(text) {
            HAStore.save(parsed)
            config = parsed
            message = nil
            return true
        }
        message = "That is not a Home Assistant setup code."
        return false
    }

    private func paste() {
        guard let text = UIPasteboard.general.string, !text.isEmpty else { message = "Nothing to paste: copy the setup link first."; return }
        apply(text)
    }

    /// The scanner is presented from UIKit, on top of whatever is showing: a cover attached to a row of this form was torn down
    /// at once on newer iOS, so the camera closed the moment it opened.
    private func presentScanner() {
        guard var top = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).flatMap({ $0.windows }).first(where: { $0.isKeyWindow })?.rootViewController else { return }
        while let next = top.presentedViewController { top = next }
        var host: UIHostingController<QRScannerSheet>!
        let sheet = QRScannerSheet(
            onResult: { text in host.dismiss(animated: true) { apply(text) } },
            onCancel: { host.dismiss(animated: true) }
        )
        host = UIHostingController(rootView: sheet)
        host.modalPresentationStyle = .fullScreen
        top.present(host, animated: true)
    }
}
