import SwiftUI

@main
struct PhoneBoxApp: App {
    @StateObject private var pairing = PairingStore()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(pairing)
                .preferredColorScheme(.dark)
                .tint(Color(red: 1.0, green: 0.62, blue: 0.24))
                .onOpenURL { url in // phoneboxha://setup?...: the iPhone's Camera app opened a Home Assistant setup QR
                    guard let cfg = HAStore.parse(url.absoluteString) else { return }
                    HAStore.save(cfg)
                    NotificationCenter.default.post(name: .phoneboxHAChanged, object: nil)
                }
        }
    }
}
