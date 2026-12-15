import Foundation
import Observation
import Security

struct Credentials: Codable, Equatable {
    let server: URL
    let token: String
    var api: BentoAPI { BentoAPI(server: server, token: token) }
}

enum Keychain {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "ai.usebento.ios",
        kSecAttrAccount as String: "server-session"
    ]

    struct Failure: LocalizedError {
        let errorDescription: String? = "Bento could not access the device Keychain."
    }

    static func load() throws -> Credentials? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw Failure() }
        return try JSONDecoder().decode(Credentials.self, from: data)
    }

    static func save(_ credentials: Credentials) throws {
        let data = try JSONEncoder().encode(credentials)
        let update = [kSecValueData as String: data]
        let status = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw Failure() }
        var item = query
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw Failure() }
    }

    static func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure() }
    }
}

@MainActor @Observable
final class Session {
    struct Approval {
        let url: URL
        let code: String
    }

    private(set) var credentials: Credentials?
    private(set) var approval: Approval?
    private(set) var error: String?
    var address = ""
    var attempt: UUID?

    init() {
        do { credentials = try Keychain.load(); address = credentials?.server.absoluteString ?? "" }
        catch { self.error = error.localizedDescription }
    }

    func signIn(_ attempt: UUID) async {
        error = nil
        do {
            let api = BentoAPI(server: try BentoAPI.address(address))
            let code = try await api.requestCode()
            try Task.checkCancellation()
            guard self.attempt == attempt else { return }
            approval = Approval(url: try code.approvalURL(on: api.server), code: code.user_code)
            let token = try await api.poll(code)
            try Task.checkCancellation()
            guard self.attempt == attempt else { return }
            let saved = Credentials(server: api.server, token: token)
            try Keychain.save(saved)
            credentials = saved
        } catch {
            if !Task.isCancelled, self.attempt == attempt { self.error = error.localizedDescription }
        }
        if self.attempt == attempt { cancel() }
    }

    func cancel() { attempt = nil; approval = nil }

    func signOut(_ expected: Credentials, expired: Bool = false) {
        guard credentials == expected else { return }
        do {
            try Keychain.clear()
            credentials = nil
            error = expired ? APIError.http(401, nil, nil).localizedDescription : nil
            if !expired {
                // Signing out locally must still work when the server is unreachable.
                Task { try? await expected.api.revokeSession() }
            }
        } catch { self.error = error.localizedDescription }
    }
}
