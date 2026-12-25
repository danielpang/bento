import Foundation

struct Project: Codable, Identifiable, Hashable {
    let id: String
    let name: String
}

struct Team: Decodable, Identifiable {
    let id: String
    let name: String
}

struct SessionInfo: Decodable {
    struct Details: Decodable { let activeOrganizationId: String? }
    let session: Details
}

struct Flags: Decodable {
    let betaTesters: Bool
}

struct Chat: Decodable {
    struct Agent: Decodable { let name: String }
    struct Run: Decodable { let id: String; let status: String }
    let featureId: String?
    let coordinatorAgent: Agent?
    let run: Run?
}

struct Conversation: Decodable {
    struct Block: Decodable {
        let runId: String
        let status: String
        let events: [RecordedEvent]
        let earlier: Int
    }
    struct Pending: Decodable {
        let id: String
        let text: String
        let status: String
        let createdAt: String
    }
    let blocks: [Block]
    let pending: [Pending]
}

struct RecordedEvent: Decodable {
    let type: String
    let role: String?
    let text: String?
    let recordedAt: String?
    let error: String?
    let progress: Bool?
}

struct DeviceCode: Decodable {
    let device_code: String
    let user_code: String
    let verification_uri: String
    let verification_uri_complete: String?
    let expires_in: Int
    let interval: Int

    func approvalURL(on server: URL) throws -> URL {
        guard let url = URL(string: verification_uri_complete ?? verification_uri, relativeTo: server)?.absoluteURL,
              url.scheme == server.scheme, url.host?.lowercased() == server.host?.lowercased(),
              (url.port ?? (url.scheme == "https" ? 443 : 80)) == (server.port ?? (server.scheme == "https" ? 443 : 80)),
              url.user == nil, url.password == nil,
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw APIError.invalidResponse }
        if !(parts.queryItems ?? []).contains(where: { $0.name == "user_code" }) {
            parts.queryItems = (parts.queryItems ?? []) + [URLQueryItem(name: "user_code", value: user_code)]
        }
        guard let result = parts.url else { throw APIError.invalidResponse }
        return result
    }
}

struct DeviceToken: Decodable {
    let access_token: String?
    let error: String?
}

enum APIError: LocalizedError {
    case invalidServer, invalidResponse, loginExpired, loginDenied, disconnected
    case http(Int, String?, String?)

    var status: Int? { if case .http(let status, _, _) = self { status } else { nil } }
    var code: String? { if case .http(_, _, let code) = self { code } else { nil } }
    var errorDescription: String? {
        switch self {
        case .invalidServer: "Enter the HTTPS address of your Bento server."
        case .invalidResponse: "This server did not return the expected Bento response. Check the address and server version."
        case .loginExpired: "The approval code expired. Start sign-in again."
        case .loginDenied: "Sign-in was denied in the browser."
        case .disconnected: "Live updates were interrupted. Reconnecting…"
        case .http(401, _, _): "Your session has expired. Sign in again."
        case .http(404, _, _): "This Bento resource is unavailable or you no longer have access."
        case .http(let status, let message, _): message ?? "The server returned HTTP \(status)."
        }
    }
}

struct SSEFrame: Equatable {
    let event: String
    let id: String?
    let data: String
}

struct SSEParser {
    private var event = "message"
    private var id: String?
    private var data: [String] = []

    mutating func feed(_ line: String) -> SSEFrame? {
        if line.isEmpty {
            defer { event = "message"; id = nil; data = [] }
            return data.isEmpty ? nil : SSEFrame(event: event, id: id, data: data.joined(separator: "\n"))
        }
        let fields = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        let raw = fields.count > 1 ? fields[1] : ""
        let value = raw.first == " " ? String(raw.dropFirst()) : String(raw)
        switch fields[0] {
        case "event": event = value
        case "id": id = value
        case "data": data.append(value)
        default: break
        }
        return nil
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}

struct BentoAPI {
    static let clientID = "bento-ios"
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCache = nil
        return URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }()
    let server: URL
    var token: String? = nil

    static func address(_ input: String) throws -> URL {
        guard var parts = URLComponents(string: input.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil, parts.path.isEmpty || parts.path == "/" else { throw APIError.invalidServer }
        parts.scheme = parts.scheme?.lowercased()
        var allowed = parts.scheme == "https"
        #if DEBUG && targetEnvironment(simulator)
        allowed = allowed || (parts.scheme == "http" && ["localhost", "127.0.0.1"].contains(host.lowercased()))
        #endif
        guard allowed else { throw APIError.invalidServer }
        parts.path = ""
        guard let url = parts.url else { throw APIError.invalidServer }
        return url
    }

    func teams() async throws -> [Team] { try await get("api", "auth", "organization", "list") }

    func activeTeam() async throws -> String? {
        let request = request(["api", "auth", "get-session"])
        guard let info = try decode(SessionInfo?.self, from: await load(request)) else {
            throw APIError.http(401, nil, nil)
        }
        return info.session.activeOrganizationId
    }

    func selectTeam(_ id: String?) async throws {
        // An explicit null selects the personal workspace.
        let body = ["organizationId": id]
        _ = try await load(post(["api", "auth", "organization", "set-active"], body))
    }

    func revokeSession() async throws {
        _ = try await load(post(["api", "auth", "sign-out"], [String: String]()))
    }

    func projects() async throws -> [Project] { try await get("api", "projects") }
    func flags() async throws -> Flags { try await get("api", "flags") }
    func chat(_ id: String) async throws -> Chat { try await get("api", "projects", id, "chat") }
    func conversation(_ id: String) async throws -> Conversation { try await get("api", "features", id, "conversation") }

    func send(_ text: String, feature: String) async throws {
        struct Body: Encodable { let text: String }
        _ = try await load(post(["api", "features", feature, "message"], Body(text: text)))
    }

    func start(_ text: String, project: String, cli: String?, model: String?) async throws {
        struct Body: Encodable { let prompt: String; let cli: String?; let model: String? }
        _ = try await load(post(["api", "projects", project, "chat", "start"], Body(prompt: text, cli: cli, model: model)))
    }

    func requestCode() async throws -> DeviceCode {
        struct Body: Encodable { let client_id = BentoAPI.clientID; let scope = "board" }
        return try decode(DeviceCode.self, from: await load(post(["api", "auth", "device", "code"], Body())))
    }

    func poll(_ code: DeviceCode) async throws -> String {
        struct Body: Encodable {
            let grant_type = "urn:ietf:params:oauth:grant-type:device_code"
            let device_code: String
            let client_id = BentoAPI.clientID
        }
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(max(0, code.expires_in))
        var interval = max(1, code.interval)
        while clock.now < deadline {
            try await clock.sleep(until: min(deadline, clock.now + .seconds(interval)))
            guard clock.now < deadline else { break }
            let (data, response) = try await Self.session.data(for: post(["api", "auth", "device", "token"], Body(device_code: code.device_code)))
            let payload = try? JSONDecoder().decode(DeviceToken.self, from: data)
            if let http = response as? HTTPURLResponse, http.statusCode == 200,
               let token = payload?.access_token, !token.isEmpty { return token }
            switch payload?.error {
            case "authorization_pending": continue
            case "slow_down": interval += 5
            case "access_denied": throw APIError.loginDenied
            case "expired_token": throw APIError.loginExpired
            default: try validate(response, data: data); throw APIError.invalidResponse
            }
        }
        throw APIError.loginExpired
    }

    /// Consumes on the caller's task, so cancelling the screen also cancels URLSession work.
    @MainActor
    func events(_ path: [String], since: Int? = nil, connected: () -> Void = {},
                receive: (SSEFrame) -> Bool) async throws {
        let query = since.map { [URLQueryItem(name: "since", value: String($0))] } ?? []
        var request = request(path, query: query)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.timeoutInterval = 60
        let (bytes, response) = try await Self.session.bytes(for: request)
        defer { bytes.task.cancel() }
        try validate(response)
        guard let http = response as? HTTPURLResponse,
              http.mimeType == "text/event-stream" else { throw APIError.invalidResponse }
        try Task.checkCancellation()
        connected()
        var parser = SSEParser()
        // AsyncBytes.lines drops empty lines, which are significant frame boundaries.
        var line: [UInt8] = []
        var afterCR = false
        for try await byte in bytes {
            try Task.checkCancellation()
            if byte == 10 && afterCR { afterCR = false; continue }
            afterCR = byte == 13
            if byte == 10 || byte == 13 {
                let text = String(decoding: line, as: UTF8.self)
                line.removeAll(keepingCapacity: true)
                if let frame = parser.feed(text), !receive(frame) { return }
            } else {
                line.append(byte)
            }
        }
        throw APIError.disconnected
    }

    private func get<T: Decodable>(_ path: String...) async throws -> T {
        try decode(T.self, from: await load(request(path)))
    }

    private func post(_ path: [String], _ body: some Encodable) throws -> URLRequest {
        var request = request(path)
        request.httpMethod = "POST"
        request.httpBody = try JSONEncoder().encode(body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return request
    }

    private func request(_ path: [String], query: [URLQueryItem] = []) -> URLRequest {
        var url = server
        for segment in path { url = url.appending(component: segment) }
        if !query.isEmpty { url.append(queryItems: query) }
        var request = URLRequest(url: url, timeoutInterval: 30)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    private func load(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await Self.session.data(for: request)
        try validate(response, data: data)
        return data
    }

    private func validate(_ response: URLResponse, data: Data = Data()) throws {
        struct Failure: Decodable { let error: String?; let message: String?; let code: String? }
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            let failure = try? JSONDecoder().decode(Failure.self, from: data)
            throw APIError.http(http.statusCode, failure?.error ?? failure?.message, failure?.code)
        }
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do { return try JSONDecoder().decode(type, from: data) }
        catch { throw APIError.invalidResponse }
    }
}
