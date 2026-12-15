import Foundation
import Observation

struct Bubble: Identifiable {
    let id: String
    let role: String
    let text: String
    var note: String? = nil
}

struct LiveRun {
    let id: String
    private(set) var cursor = 0
    private(set) var events: [RecordedEvent] = []
    private(set) var draft = ""

    var bubbles: [Bubble] { Self.bubbles(events, run: id) }

    /// Returns false for a terminal frame. Only persisted events advance the cursor.
    mutating func receive(_ frame: SSEFrame) throws -> Bool {
        let data = Data(frame.data.utf8)
        let decoder = JSONDecoder()
        switch frame.event {
        case "run_event":
            guard let seq = frame.id.flatMap(Int.init), seq > 0 else { throw APIError.invalidResponse }
            guard seq > cursor else { break }
            let event = try decoder.decode(RecordedEvent.self, from: data)
            events.append(event)
            cursor = seq
            if (event.type == "message" && event.role == "assistant") || event.type == "result" { draft = "" }
        case "run_delta":
            struct Delta: Decodable { let channel: String; let text: String; let offset: Int }
            let delta = try decoder.decode(Delta.self, from: data)
            guard delta.channel == "text" else { break }
            if delta.offset == 0 { draft = delta.text }
            else if delta.offset == draft.utf16.count { draft += delta.text }
        case "done": draft = ""; return false
        default: break
        }
        return true
    }

    mutating func resetDraft() { draft = "" }

    static func bubbles(_ events: [RecordedEvent], run: String) -> [Bubble] {
        events.enumerated().compactMap { index, event in
            let id = "\(run)/\(index)"
            if event.progress == true, index + 1 < events.count, events[index + 1].progress == true { return nil }
            if event.type == "message", let text = event.text, !text.isEmpty {
                return Bubble(id: id, role: event.role ?? "system", text: text)
            }
            if event.type == "result", let error = event.error, !error.isEmpty {
                return Bubble(id: id, role: "system", text: error)
            }
            return nil
        }
    }
}

struct Transcript {
    private(set) var history: [Conversation.Block] = []
    private(set) var pending: [Conversation.Pending] = []
    var live: LiveRun?

    mutating func apply(_ snapshot: Conversation, latest: Chat.Run?) {
        history = snapshot.blocks
        pending = snapshot.pending
        if let latest, !history.contains(where: { $0.runId == latest.id }) {
            if live?.id != latest.id { live = LiveRun(id: latest.id) }
        } else { live = nil }
    }

    var bubbles: [Bubble] {
        var rows = history.flatMap { block in
            var messages = LiveRun.bubbles(block.events, run: block.runId)
            if block.earlier > 0 {
                messages.insert(Bubble(id: "\(block.runId)/earlier", role: "system", text: "Earlier activity is not shown."), at: 0)
            }
            if ["failed", "cancelled"].contains(block.status) {
                messages.append(Bubble(id: "\(block.runId)/status", role: "system", text: "Run \(block.status)."))
            }
            return messages
        }
        rows += live?.bubbles ?? []
        if let draft = live?.draft, !draft.isEmpty {
            rows.append(Bubble(id: "draft", role: "assistant", text: draft, note: "Writing…"))
        }
        // A queued snapshot can race the stream echo. Match only newer echoes,
        // consuming each once so a legitimate repeat still appears.
        var echoes: [String: [String]] = [:]
        if pending.contains(where: { $0.status == "queued" }) {
            for event in history.flatMap(\.events) + (live?.events ?? []) where event.role == "user" {
                if let text = event.text, let time = event.recordedAt { echoes[text, default: []].append(time) }
            }
        }
        for message in pending where message.status == "queued" {
            if let index = echoes[message.text]?.firstIndex(where: { $0 >= message.createdAt }) {
                echoes[message.text]?.remove(at: index)
            } else {
                rows.append(Bubble(id: "pending/\(message.id)", role: "user", text: message.text, note: "Queued"))
            }
        }
        return rows
    }
}

@MainActor @Observable
final class ChatModel {
    private(set) var chat: Chat?
    private(set) var transcript = Transcript()
    private(set) var betaRequired = false
    private(set) var loadError: String?
    private(set) var connectionError: String?
    private(set) var runError: String?
    private(set) var sendError: String?
    private(set) var sending = false
    private(set) var checking = true
    var text = ""
    var cli = ""
    var model = ""

    private let api: BentoAPI
    private let project: Project
    private let expired: () -> Void
    @ObservationIgnored private var refresh: AsyncStream<Void>.Continuation?

    init(api: BentoAPI, project: Project, expired: @escaping () -> Void) {
        self.api = api
        self.project = project
        self.expired = expired
    }

    var needsAgent: Bool { chat?.featureId == nil && chat?.coordinatorAgent == nil }
    var canSend: Bool {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return chat != nil && !checking && !sending && loadError == nil && !clean.isEmpty && clean.utf16.count <= 20_000
            && (!needsAgent || (!cli.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
    }

    func retry() { refresh?.yield(()) }

    func followProject() async {
        let (requests, continuation) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        refresh = continuation
        checking = true
        defer { continuation.finish() }
        continuation.yield(())
        async let board: Void = followBoard(continuation)
        for await _ in requests {
            guard !Task.isCancelled else { break }
            await reload()
        }
        await board
    }

    private func reload() async {
        do {
            let allowed = try await api.flags().betaTesters
            try Task.checkCancellation()
            guard allowed else {
                chat = nil; transcript = Transcript(); betaRequired = true; loadError = nil; checking = false
                return
            }
            let view = try await api.chat(project.id)
            let snapshot: Conversation
            if let card = view.featureId { snapshot = try await api.conversation(card) }
            else { snapshot = Conversation(blocks: [], pending: []) }
            try Task.checkCancellation()
            if chat?.featureId != view.featureId { transcript = Transcript() }
            chat = view
            transcript.apply(snapshot, latest: view.run)
            betaRequired = false
            loadError = nil
        } catch {
            guard !Task.isCancelled else { return }
            if handleExpiry(error) { return }
            if [403, 404].contains((error as? APIError)?.status ?? 0) { chat = nil; transcript = Transcript() }
            loadError = error.localizedDescription
        }
        checking = false
    }

    private func followBoard(_ continuation: AsyncStream<Void>.Continuation) async {
        struct Change: Decodable { let type: String; let featureId: String? }
        var pause = 1
        while !Task.isCancelled {
            do {
                try await api.events(["api", "board", project.id, "events"], connected: {
                    pause = 1
                    connectionError = nil
                    continuation.yield(())
                }) { frame in
                    guard frame.event == "board_event",
                          let change = try? JSONDecoder().decode(Change.self, from: Data(frame.data.utf8)),
                          let card = change.featureId, chat?.featureId == nil || chat?.featureId == card,
                          ["feature_updated", "run_updated", "feature_deleted"].contains(change.type) else { return true }
                    continuation.yield(())
                    return true
                }
            } catch {
                guard !Task.isCancelled else { return }
                if handleExpiry(error) { return }
                continuation.yield(())
                if [403, 404].contains((error as? APIError)?.status ?? 0) { return }
                connectionError = APIError.disconnected.localizedDescription
            }
            try? await Task.sleep(for: .seconds(pause))
            pause = min(15, pause * 2)
        }
    }

    func followRun(_ id: String) async {
        var pause = 1
        while !Task.isCancelled, transcript.live?.id == id {
            do {
                var decodeError: Error?
                transcript.live?.resetDraft()
                try await api.events(["api", "runs", id, "events"], since: transcript.live?.cursor, connected: {
                    runError = nil
                }) { frame in
                    guard var live = transcript.live, live.id == id else { return false }
                    do {
                        let previousCursor = live.cursor
                        let keepGoing = try live.receive(frame)
                        transcript.live = live
                        if frame.event == "run_turn" || (frame.event == "run_event" && live.cursor > previousCursor && live.events.last?.role == "user") {
                            retry()
                        }
                        if !keepGoing { retry() }
                        if live.cursor > previousCursor { pause = 1 }
                        return keepGoing
                    } catch { decodeError = error; return false }
                }
                if let decodeError { throw decodeError }
                // Keep retrying if the terminal history refresh fails. The cursor is retained.
                try await Task.sleep(for: .seconds(2))
            } catch {
                guard !Task.isCancelled else { return }
                if handleExpiry(error) { return }
                retry()
                if [403, 404].contains((error as? APIError)?.status ?? 0) {
                    runError = error.localizedDescription
                    return
                }
                runError = APIError.disconnected.localizedDescription
                try? await Task.sleep(for: .seconds(pause))
                pause = min(15, pause * 2)
            }
        }
    }

    func send() async {
        guard canSend, let chat else { return }
        sending = true
        sendError = nil
        defer { sending = false }
        let original = text
        let prompt = original.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            if let card = chat.featureId { try await api.send(prompt, feature: card) }
            else {
                try await api.start(prompt, project: project.id,
                                    cli: needsAgent ? cli.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
                                    model: needsAgent ? model.trimmingCharacters(in: .whitespacesAndNewlines) : nil)
            }
            if text == original { text = "" }
        } catch {
            if !handleExpiry(error) {
                if (error as? APIError)?.code == "CHAT_STARTED" {
                    sendError = "Someone already started this chat. Review the conversation before sending again."
                } else if error is URLError || error is CancellationError || ((error as? APIError)?.status ?? 0) >= 500 {
                    sendError = "Bento could not confirm delivery. Check the conversation before sending again."
                } else { sendError = error.localizedDescription }
            }
        }
        retry()
    }

    @discardableResult private func handleExpiry(_ error: Error) -> Bool {
        guard (error as? APIError)?.status == 401 else { return false }
        expired()
        return true
    }
}
