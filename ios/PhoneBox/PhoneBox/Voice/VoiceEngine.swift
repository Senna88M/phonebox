import AVFoundation
import UIKit
import WebKit

/// Jarvis on the phone: the microphone goes to Home Assistant's Assist pipeline ("Jarvis EN": wake word "hey jarvis",
/// speech to text, the Jarvis conversation agent, the Jarvis voice) over HA's WebSocket API. The wake word is detected on
/// the home server, so nothing is recognised on the phone; the microphone only streams while the phone is charging
/// (the app turns that on and off), or for one request when the mic button is pressed.
/// What happens is told to the panel as events (wake, listening, transcript, thinking, reply, speaking, idle, error).
final class VoiceEngine: NSObject, AVAudioPlayerDelegate {
    enum Mode { case wake, ptt }

    var onEvent: (([String: Any]) -> Void)?

    private let lock = NSLock()
    private var handlerId: UInt8?          // HA's id for the audio stream of the current run (nil: do not send audio)
    private var wakeEnabled = false
    private var pttPending = false
    private var speaking = false
    private var runAfterSpeech = false
    private var authed = false
    private var runActive = false
    private var mode: Mode = .wake
    private var nextId = 10
    private var runId = 0
    private var listId = 1
    private var pipelineId: String?
    private var ws: URLSessionWebSocketTask?
    private var session: URLSession?
    private let audio = AVAudioEngine()
    private var converter: AVAudioConverter?
    private var tapInstalled = false
    private var player: AVAudioPlayer?
    private var retry: DispatchWorkItem?
    private var lastLevel: CFTimeInterval = 0
    private var agcGain = 1.0  // automatic gain (audio thread only): the phone's microphone is quiet at arm's length
    private var conversationId: String?     // the thread of the last request: a follow-up within 45 s continues it
    private var conversationAt = Date.distantPast
    private var continueNext = false         // the assistant asked something: listen again without the wake word
    private var lastReply = ""
    private var pipelines: [(name: String, id: String)] = []
    private var preferredPipeline: String?
    private var activeLang = VoiceEngine.language()

    /// "en" (the Jarvis EN pipeline) or "nl" (the Dutch Jarvis pipeline), from the Voice settings.
    static func language() -> String { UserDefaults.standard.string(forKey: "voiceLang") == "nl" ? "nl" : "en" }

    override init() {
        super.init()
        NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self, self.activeLang != Self.language() else { return }
            self.activeLang = Self.language()
            self.conversationId = nil  // a thread in the other language would confuse the agent
            self.continueNext = false
            if self.authed { self.pickPipeline(); self.restartRun() }
        }
    }

    private func pickPipeline() {
        let want = activeLang == "nl" ? "Jarvis" : "Jarvis EN"
        pipelineId = pipelines.first { $0.name == want }?.id ?? preferredPipeline
    }

    // MARK: control (main thread)

    func setWakeEnabled(_ on: Bool) {
        guard on != wakeEnabled else { return }
        wakeEnabled = on
        reconcile()
    }

    /// One spoken request without the wake word (the mic button).
    func pushToTalk() {
        pttPending = true
        stopSpeech()
        if ws == nil { reconcile() } else if authed { restartRun() }
        emit(["type": "listening"])
    }

    func cancel() {
        pttPending = false
        stopSpeech()
        lock.lock(); handlerId = nil; lock.unlock()
        emit(["type": "idle"])
        if wakeEnabled && authed { restartRun() } else { if authed, runActive, runId != 0 { send(["id": nextIdValue(), "type": "unsubscribe_events", "subscription": runId]) }; reconcile() }
    }

    func shutdown() {
        wakeEnabled = false
        pttPending = false
        stopSpeech()
        teardown()
    }

    private func reconcile() {
        if wakeEnabled || pttPending {
            if ws == nil { connect() }
        } else {
            teardown()
        }
    }

    private func teardown() {
        retry?.cancel()
        lock.lock(); handlerId = nil; lock.unlock()
        if tapInstalled { audio.inputNode.removeTap(onBus: 0); tapInstalled = false }
        if audio.isRunning { audio.stop() }
        ws?.cancel(with: .goingAway, reason: nil)
        ws = nil
        session?.invalidateAndCancel()
        session = nil
        authed = false
        runId = 0
        runActive = false
        if !speaking { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    }

    // MARK: connection

    private var hostIndex = 0
    private var currentHost = ""

    private func connect() {
        guard let cfg = HAStore.load() else {
            emit(["type": "error", "message": "Home Assistant is not set up"])
            return
        }
        let hosts = HAStore.hosts(cfg)
        let host = hosts[hostIndex % hosts.count]  // a failed connection moves on to the next address (home, then Tailscale)
        guard let url = URL(string: "wss://\(host):\(cfg.port)/api/websocket") else {
            emit(["type": "error", "message": "Home Assistant is not set up"])
            return
        }
        currentHost = host
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] granted in
            DispatchQueue.main.async {
                guard let self else { return }
                guard granted else { self.emit(["type": "error", "message": "Microphone access is off (Settings › PhoneBox)"]); self.wakeEnabled = false; self.pttPending = false; return }
                guard self.ws == nil, self.wakeEnabled || self.pttPending else { return }
                let s = URLSession(configuration: .ephemeral, delegate: HATrust(cfg), delegateQueue: nil)
                let t = s.webSocketTask(with: url)
                self.session = s
                self.ws = t
                self.authed = false
                t.resume()
                self.receive(t)
            }
        }
    }

    private func receive(_ t: URLSessionWebSocketTask) {
        t.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, t === self.ws else { return }
                switch result {
                case .failure(let error):
                    self.failed("connection lost (\(error.localizedDescription))")
                case .success(let message):
                    if case .string(let text) = message { self.handle(text) }
                    self.receive(t)
                }
            }
        }
    }

    private func failed(_ why: String) {
        if !authed { hostIndex += 1 }  // never got in: try the other address next time
        emit(["type": "error", "message": why])
        teardown()
        // the wake word keeps trying while the phone charges
        let work = DispatchWorkItem { [weak self] in self?.reconcile() }
        retry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 8, execute: work)
    }

    private func nextIdValue() -> Int { nextId += 1; return nextId }

    private func send(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object), let text = String(data: data, encoding: .utf8) else { return }
        ws?.send(.string(text)) { _ in }
    }

    // MARK: messages

    private func handle(_ text: String) {
        guard let d = text.data(using: .utf8), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let type = o["type"] as? String else { return }
        switch type {
        case "auth_required":
            if let cfg = HAStore.load() { send(["type": "auth", "access_token": cfg.token]) }
        case "auth_ok":
            authed = true
            hostIndex = 0
            HAStore.noteWorked(currentHost)
            send(["id": listId, "type": "assist_pipeline/pipeline/list"])
        case "auth_invalid":
            failed("the Home Assistant token was rejected")
        case "result":
            if (o["id"] as? Int) == listId {
                let result = o["result"] as? [String: Any]
                let list = result?["pipelines"] as? [[String: Any]] ?? []
                pipelines = list.compactMap { p in (p["name"] as? String).flatMap { n in (p["id"] as? String).map { (n, $0) } } }
                preferredPipeline = result?["preferred_pipeline"] as? String
                pickPipeline()
                restartRun()
            } else if (o["id"] as? Int) == runId, (o["success"] as? Bool) == false {
                let message = ((o["error"] as? [String: Any])?["message"] as? String) ?? "the voice pipeline refused"
                failed(message)
            }
        case "event":
            if (o["id"] as? Int) == runId, let event = o["event"] as? [String: Any] { handleEvent(event) }
        default:
            break
        }
    }

    private func restartRun() {
        guard authed else { return }
        if runActive, runId != 0 { send(["id": nextIdValue(), "type": "unsubscribe_events", "subscription": runId]) } // ends the run still waiting
        mode = pttPending ? .ptt : .wake
        pttPending = false
        lock.lock(); handlerId = nil; lock.unlock()
        runId = nextIdValue()
        runActive = true
        var input: [String: Any] = ["sample_rate": 16000]
        if mode == .wake { input["timeout"] = 120 } // waits for "hey jarvis" for up to two minutes, then starts again
        var message: [String: Any] = ["id": runId, "type": "assist_pipeline/run", "start_stage": mode == .wake ? "wake_word" : "stt", "end_stage": "tts", "input": input]
        if let p = pipelineId { message["pipeline"] = p }
        if let c = conversationId, Date().timeIntervalSince(conversationAt) < 45 { message["conversation_id"] = c }
        send(message)
    }

    private func handleEvent(_ event: [String: Any]) {
        let type = event["type"] as? String ?? ""
        let data = event["data"] as? [String: Any] ?? [:]
        switch type {
        case "run-start":
            let runner = data["runner_data"] as? [String: Any]
            if let id = runner?["stt_binary_handler_id"] as? Int, id >= 0, id < 256 {
                lock.lock(); handlerId = UInt8(id); lock.unlock()
                startMic()
            }
            emit(["type": mode == .ptt ? "listening" : "idle"])
        case "wake_word-end":
            if data["wake_word_output"] is [String: Any] {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                emit(["type": "wake"])
            }
        case "stt-start":
            emit(["type": "listening"])
        case "stt-end":
            let text = ((data["stt_output"] as? [String: Any])?["text"] as? String) ?? ""
            lock.lock(); handlerId = nil; lock.unlock() // the request is heard: stop sending audio
            if Self.isEcho(text, of: lastReply) { // the microphone heard Jarvis's own voice: not a request, end this run
                send(["id": nextIdValue(), "type": "unsubscribe_events", "subscription": runId])
                runActive = false
                continueNext = false
                emit(["type": "idle"])
                DispatchQueue.main.async { [weak self] in self?.afterRun() }
                return
            }
            emit(["type": "transcript", "text": text])
        case "intent-start":
            emit(["type": "thinking"])
        case "intent-end":
            let intent = data["intent_output"] as? [String: Any]
            let speech = ((intent?["response"] as? [String: Any])?["speech"] as? [String: Any])?["plain"] as? [String: Any]
            let reply = speech?["speech"] as? String ?? ""
            if let id = intent?["conversation_id"] as? String { conversationId = id; conversationAt = Date() }
            lastReply = reply
            continueNext = (intent?["continue_conversation"] as? Bool) == true || reply.trimmingCharacters(in: .whitespaces).hasSuffix("?")
            emit(["type": "reply", "text": reply])
        case "tts-end":
            if let url = (data["tts_output"] as? [String: Any])?["url"] as? String { speak(url) }
        case "run-end":
            runActive = false
            lock.lock(); handlerId = nil; lock.unlock()
            if speaking { runAfterSpeech = true } else { afterRun() }
        case "error":
            let code = data["code"] as? String ?? ""
            if code != "wake-word-timeout" && code != "stt-no-text-recognized" {
                emit(["type": "error", "message": (data["message"] as? String) ?? "something went wrong"])
            }
        default:
            break
        }
    }

    private func afterRun() {
        if continueNext { // the reply was a question: listen for the answer at once
            continueNext = false
            pttPending = true
            reconcile()
            if ws != nil, authed { emit(["type": "listening"]); restartRun(); return }
        }
        if wakeEnabled || pttPending {
            emit(["type": "idle"])
            restartRun()
        } else {
            emit(["type": "idle"])
            reconcile()
        }
    }

    // MARK: microphone

    private func startMic() {
        if tapInstalled { if !audio.isRunning { try? audio.start() }; return }
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
        try? session.setActive(true)
        let input = audio.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0,
              let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let conv = AVAudioConverter(from: inFormat, to: outFormat) else {
            emit(["type": "error", "message": "no microphone"])
            return
        }
        converter = conv
        agcGain = 1.0
        input.installTap(onBus: 0, bufferSize: 4096, format: inFormat) { [weak self] buffer, _ in
            guard let self, let conv = self.converter else { return }
            self.lock.lock(); let handler = self.handlerId; self.lock.unlock()
            guard let handler else { return }
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16000 / inFormat.sampleRate) + 32
            guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
            var consumed = false
            var error: NSError?
            conv.convert(to: out, error: &error) { _, status in
                if consumed { status.pointee = .noDataNow; return nil }
                consumed = true
                status.pointee = .haveData
                return buffer
            }
            guard error == nil, out.frameLength > 0, let channel = out.int16ChannelData else { return }
            // the loudness (about ten times a second) drives the glow while you speak
            var sum = 0.0
            let n = Int(out.frameLength)
            for i in 0..<n { let v = Double(channel[0][i]) / 32768.0; sum += v * v }
            let now = CACurrentMediaTime()
            let level = (sum / Double(max(n, 1))).squareRoot()
            if now - self.lastLevel > 0.09 { self.lastLevel = now; self.emit(["type": "level", "v": level]) }
            // Automatic gain: bring speech to a steady level (about -23 dBFS) before it is sent, up to 12x. Only audible sound moves the
            // gain, so a quiet room is not turned into hiss; the wake word and the speech recogniser both do better with a clear signal.
            if level > 0.004 { self.agcGain += (min(12.0, max(1.0, 0.07 / level)) - self.agcGain) * 0.2 } else { self.agcGain += (1.0 - self.agcGain) * 0.02 }
            if self.agcGain > 1.05 {
                let g = Float(self.agcGain)
                for i in 0..<n { channel[0][i] = Int16(max(-32768, min(32767, Float(channel[0][i]) * g))) }
            }
            var data = Data([handler])
            data.append(Data(bytes: channel[0], count: Int(out.frameLength) * 2))
            self.ws?.send(.data(data)) { _ in }
        }
        tapInstalled = true
        audio.prepare()
        do { try audio.start() } catch { emit(["type": "error", "message": "the microphone could not start"]) }
    }

    // MARK: speech

    private func speak(_ path: String) {
        guard let cfg = HAStore.load(), let url = URL(string: path.hasPrefix("http") ? path : "https://\(currentHost.isEmpty ? cfg.host : currentHost):\(cfg.port)\(path)") else { return }
        speaking = true
        var request = URLRequest(url: url)
        request.setValue("Bearer \(cfg.token)", forHTTPHeaderField: "Authorization")
        let s = session ?? URLSession(configuration: .ephemeral, delegate: HATrust(cfg), delegateQueue: nil)
        s.dataTask(with: request) { [weak self] data, _, _ in
            DispatchQueue.main.async {
                guard let self else { return }
                guard let data, let player = try? AVAudioPlayer(data: data) else { self.speechDone(); return }
                self.player = player
                player.delegate = self
                self.emit(["type": "speaking"])
                player.play()
            }
        }.resume()
    }

    private func stopSpeech() {
        player?.stop()
        player = nil
        speaking = false
        runAfterSpeech = false
    }

    private func speechDone() {
        speaking = false
        player = nil
        emit(["type": "idle"])
        if runAfterSpeech {
            runAfterSpeech = false
            // the speaker's tail and the room's echo last a moment: listening at once would transcribe the reply
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) { [weak self] in self?.afterRun() }
        }
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        DispatchQueue.main.async { self.speechDone() }
    }

    private func emit(_ event: [String: Any]) {
        DispatchQueue.main.async { self.onEvent?(event) }
    }

    /// True when `text` is (a long enough piece of) what Jarvis just said.
    static func isEcho(_ text: String, of reply: String) -> Bool {
        func words(_ s: String) -> [String] { s.lowercased().split { !$0.isLetter && !$0.isNumber && $0 != "'" }.map(String.init) }
        let t = words(text), r = words(reply)
        guard t.count >= 4, !r.isEmpty else { return false }
        let joinedT = " " + t.joined(separator: " ") + " ", joinedR = " " + r.joined(separator: " ") + " "
        if joinedR.contains(joinedT) { return true } // a piece of the reply, word for word
        let common = Set(t).intersection(Set(r)).count
        return Double(common) / Double(Set(t).count) >= 0.85 && t.count >= 6
    }
}

/// The panel's commands for Jarvis ("ptt", "cancel"); main frame only.
final class VoiceHandler: NSObject, WKScriptMessageHandler {
    static let messageName = "phoneboxVoice"
    private weak var engine: VoiceEngine?
    init(_ engine: VoiceEngine) { self.engine = engine }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        switch cmd {
        case "ptt": engine?.pushToTalk()
        case "cancel": engine?.cancel()
        default: break
        }
    }
}
