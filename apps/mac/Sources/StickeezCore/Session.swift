import Foundation

/// Holds the access token and refreshes it with the rotating refresh token (§8.2). The new refresh
/// token is saved before it's used, and a retry after a lost response is safe (the server gives a
/// fresh token within its grace window).
public actor Session {
    public enum State: Equatable, Sendable {
        case signedIn
        /// The refresh token was rejected (revoked, expired or reused): the user must sign in again.
        case signedOut(String)
    }

    let api: API
    let secrets: SecretStore
    private var accessToken: String?
    private var expiresAt: Date = .distantPast
    private var refreshing: Task<String, Error>?
    public private(set) var state: State = .signedIn

    public init(api: API, secrets: SecretStore, initial: SessionResponse? = nil) {
        self.api = api
        self.secrets = secrets
        if let initial {
            accessToken = initial.accessToken
            expiresAt = Date(timeIntervalSince1970: initial.accessTokenExpiresAt / 1000)
        }
    }

    /// Saves the refresh token from a sign-in or account creation.
    public static func store(_ response: SessionResponse, in secrets: SecretStore) throws {
        guard let token = response.refreshToken else { throw APIError(status: 0, code: "no_refresh_token", message: "The server didn't return a session. Try signing in again.") }
        try secrets.set(.refreshToken, Data(token.utf8))
    }

    public var expiry: Date { expiresAt }

    /// A valid access token, refreshing if it expires within a minute.
    public func token() async throws -> String {
        if let accessToken, expiresAt.timeIntervalSinceNow > 60 { return accessToken }
        return try await refresh()
    }

    /// Forces a refresh (e.g. after the socket closed with 4001).
    @discardableResult
    public func refresh() async throws -> String {
        if let refreshing { return try await refreshing.value }
        let task = Task { () throws -> String in
            guard let data = try secrets.get(.refreshToken), let token = String(data: data, encoding: .utf8) else {
                throw APIError(status: 401, code: "unauthorized", message: "This Mac isn't signed in. Sign in again in Settings.")
            }
            let response = try await api.refresh(token)
            try Session.store(response, in: secrets)
            return try apply(response)
        }
        refreshing = task
        defer { refreshing = nil }
        do {
            return try await task.value
        } catch let error as APIError where error.isUnauthorized {
            state = .signedOut(error.message)
            throw error
        }
    }

    private func apply(_ response: SessionResponse) throws -> String {
        accessToken = response.accessToken
        expiresAt = Date(timeIntervalSince1970: response.accessTokenExpiresAt / 1000)
        state = .signedIn
        return response.accessToken
    }
}
