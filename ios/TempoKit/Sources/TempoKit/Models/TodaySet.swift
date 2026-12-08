import Foundation

/// The day's planned todo ids. `date` is a bare `yyyy-MM-dd` string (a Postgres `date`).
public struct TodaySet: Codable, Identifiable, Hashable, Sendable {
    public var userId: String?
    public var date: String
    public var todoIds: [UUID]
    /// False when the server has no row for the day yet — generate one. Nil on
    /// responses that predate the flag; treat nil as true.
    public var exists: Bool?
    /// Autoplan's one-line "why" for each pick, keyed by todo id. Nil when the set
    /// wasn't planned by autoplan (or predates reasons).
    public var reasons: [String: String]?

    public var id: String { date }

    /// Whether a set has been written for the day (as opposed to merely being empty).
    public var isGenerated: Bool { exists ?? true }

    /// Autoplan's reason for picking `todoId`, if it gave one. The server keys by
    /// lowercase id; `UUID.uuidString` is uppercase, so match either.
    public func reason(for todoId: UUID) -> String? {
        guard let reasons else { return nil }
        let text = reasons[todoId.uuidString.lowercased()] ?? reasons[todoId.uuidString]
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return text
    }

    public init(
        userId: String? = nil, date: String, todoIds: [UUID] = [], exists: Bool? = nil,
        reasons: [String: String]? = nil
    ) {
        self.userId = userId
        self.date = date
        self.todoIds = todoIds
        self.exists = exists
        self.reasons = reasons
    }
}
