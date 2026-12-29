import Foundation
import TempoKit
import UserNotifications

/// Turns `reminderAt` into local notifications that fire with the app closed.
///
/// `sync(todos:)` is called by `AppModel` after every load and mutation: it schedules
/// one request per todo whose reminder is still ahead (identifier = todo id) and
/// removes pending requests for todos that no longer qualify. While the server is pushing
/// reminders to this device (`PushRegistration.isActive`) it schedules none, so a reminder
/// never arrives twice. The server's
/// `reminderAt` is left alone on purpose; the web client clears it after firing and
/// the phone shouldn't fight that.
///
/// Syncing never asks for permission; `requestPermissionIfUndecided()` does.
@MainActor
final class ReminderScheduler {
    private let center: UNUserNotificationCenter
    private var syncTask: Task<Void, Never>?

    init(center: UNUserNotificationCenter = .current()) {
        self.center = center
    }

    /// Mirrors `GENTLE_MESSAGES` in `useReminderScheduler.ts` (PRD §7.4: neutral language).
    static let phrasings: [(String) -> String] = [
        { "Hey, you had this on your list: \($0)" },
        { "Gentle nudge: \($0)" },
        { "Whenever you're ready: \($0)" },
        { "Still on your radar? \($0)" },
    ]

    /// Picks a phrasing that stays the same for a given todo across reschedules and
    /// launches (`hashValue` is per-process, so sum the id's bytes instead).
    static func body(for todo: Todo) -> String {
        let sum = withUnsafeBytes(of: todo.id.uuid) { $0.reduce(0) { $0 &+ Int($1) } }
        return phrasings[sum % phrasings.count](todo.title)
    }

    static func qualifies(_ todo: Todo, now: Date) -> Bool {
        guard let at = todo.reminderAt, todo.status != .done else { return false }
        return at > now
    }

    func sync(todos: [Todo]) {
        syncTask?.cancel()
        let snapshot = todos
        syncTask = Task { [weak self] in
            guard let self else { return }
            await self.reschedule(snapshot)
        }
    }

    private func reschedule(_ todos: [Todo]) async {
        guard await isAuthorized() else { return }

        let now = Date()
        let wanted = PushRegistration.shared.isActive ? [] : todos.filter { Self.qualifies($0, now: now) }
        let wantedIds = Set(wanted.map { $0.id.uuidString.lowercased() })

        // Only reminders are ours to prune (their identifiers are todo ids); the timer nudge isn't.
        let pending = await center.pendingNotificationRequests()
        let stale = pending.map(\.identifier).filter { UUID(uuidString: $0) != nil && !wantedIds.contains($0) }
        if !stale.isEmpty {
            center.removePendingNotificationRequests(withIdentifiers: stale)
        }
        if Task.isCancelled { return }

        for todo in wanted {
            guard let at = todo.reminderAt else { continue }
            let content = UNMutableNotificationContent()
            content.title = todo.title
            content.body = Self.body(for: todo)
            content.sound = .default
            content.threadIdentifier = "reminders"
            content.userInfo = ["kind": "reminder", "todoId": todo.id.uuidString.lowercased()]

            let components = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: at)
            let trigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: false)
            let request = UNNotificationRequest(
                identifier: todo.id.uuidString.lowercased(), content: content, trigger: trigger
            )
            // Adding with an existing identifier replaces it, so a moved reminder just moves.
            try? await center.add(request)
        }
    }

    /// Shows iOS's permission prompt if it has never been answered. Only call this right after
    /// something that needs notifications (a reminder set, the morning plan turned on), never on
    /// launch: iOS shows the prompt once, and a no can only be undone in the Settings app.
    /// Returns true when the person just allowed notifications.
    func requestPermissionIfUndecided() async -> Bool {
        guard await center.notificationSettings().authorizationStatus == .notDetermined else { return false }
        let granted = (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
        if granted { PushRegistration.shared.permissionGranted() }
        return granted
    }

    /// Whether we may schedule. Never prompts: this runs on every sync, launch included.
    private func isAuthorized() async -> Bool {
        switch await center.notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: true
        default: false
        }
    }
}
