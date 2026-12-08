import SwiftUI
import TempoKit

/// One task card on Today. Mirrors `TodoItem.tsx`: title, then a wrap of quiet chips.
struct TodoRow: View {
    let todo: Todo
    /// Inbox hides the energy chip, as `Inbox.tsx` does with `showEnergy={false}`.
    var showEnergy = true
    /// Autoplan's one-line "why" under the title (Today only), as `TodoItem.tsx` shows it.
    var reason: String? = nil
    /// Today's leading play affordance; nil hides it (other lists, or a timer already running).
    var onStart: (() -> Void)? = nil
    /// Today's trailing complete circle; nil hides it. Called ~700 ms after the tap, once the
    /// check, sparkle and fade have played, as `TodoItem.tsx` does.
    var onComplete: (() -> Void)? = nil

    @State private var completing = false
    @State private var sparkles = 0

    private static let dueFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US")
        f.dateFormat = "MMM d"
        return f
    }()

    var body: some View {
        HStack(alignment: .top, spacing: Theme.grid) {
            if let onStart {
                PlayButton(action: onStart)
                    .accessibilityLabel("Start timer for \(todo.title)")
                    // Pull the 44pt target up and left so the glyph sits on the title's line.
                    .padding(.top, -12)
                    .padding(.leading, -12)
            }
            content
            if onComplete != nil {
                completeButton
                    // Pull the 44pt target up and right so the circle sits on the title's line.
                    .padding(.top, -12)
                    .padding(.trailing, -12)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Theme.grid * 2)
        .background(
            Theme.surfaceContainerLowest,
            in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
        )
        .opacity(completing ? 0 : 1)
        // Outside the fade, centred on the complete control (16pt padding − 12pt pull = 4pt).
        .overlay(alignment: .topTrailing) {
            if onComplete != nil {
                CompletionSparkle(trigger: sparkles)
                    .frame(width: 44, height: 44)
                    .padding(.top, 4)
                    .padding(.trailing, 4)
            }
        }
        .offset(x: completing ? 16 : 0)
        .animation(.easeOut(duration: 0.5), value: completing)
        .sensoryFeedback(.success, trigger: completing) { _, new in new }
        // The List can hand a row its old state back when the same todo returns (Undo, or a
        // refresh after undoing elsewhere), which would leave it faded out. Start visible.
        .onAppear { completing = false }
        .accessibilityElement(children: .contain)
    }

    private var completeButton: some View {
        Button {
            guard !completing, let onComplete else { return }
            completing = true
            sparkles += 1
            Task {
                try? await Task.sleep(for: .milliseconds(700))
                onComplete()
            }
        } label: {
            ZStack {
                Circle()
                    .strokeBorder(completing ? Theme.primary : Theme.outlineVariant, lineWidth: 2)
                    .background(Circle().fill(completing ? Theme.primary : .clear))
                    .frame(width: 20, height: 20)
                Image(systemName: "checkmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(Theme.onPrimary)
                    .opacity(completing ? 1 : 0)
            }
            .scaleEffect(completing ? 1.1 : 1)
            .animation(.spring(duration: 0.3), value: completing)
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(completing)
        .accessibilityLabel("Complete \"\(todo.title)\"")
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: Theme.grid) {
            Text(todo.title.isEmpty ? "Untitled" : todo.title)
                .font(Theme.font(size: 15))
                .foregroundStyle(Theme.onSurface)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)

            if let reason {
                Text(reason)
                    .font(Theme.font(size: 13))
                    .foregroundStyle(Theme.onSurfaceVariant)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, -Theme.grid / 2)
            }

            if hasMetadata {
                FlowLayout(spacing: 6) {
                    if let project = todo.project, !project.isEmpty {
                        Chip(text: project, background: Theme.primaryContainer, foreground: Theme.onSurface)
                    }
                    if showEnergy, let energy = todo.energyLevel {
                        Chip(text: Self.label(for: energy))
                    }
                    if let size = todo.size {
                        Chip(text: Self.label(for: size))
                    }
                    if let impact = todo.impact {
                        Chip(text: "Impact \(impact)/5")
                    }
                    if let minutes = todo.estimatedMinutes, minutes > 0 {
                        Chip(text: TimeMath.formatMinutes(minutes), background: Theme.surfaceContainerHigh)
                    }
                    if let due = todo.dueDate {
                        meta(Self.dueFormatter.string(from: due))
                    }
                    if let rule = todo.recurrence {
                        meta(Recurrence.describeRecurrence(rule), symbol: "repeat")
                    }
                    if let reminder = todo.reminderAt {
                        meta(Self.dueFormatter.string(from: reminder), symbol: "bell", color: Theme.primary.opacity(0.7))
                    }
                    if todo.noteId != nil {
                        meta("Note", symbol: "note.text", color: Theme.primary.opacity(0.7))
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var hasMetadata: Bool {
        (todo.project?.isEmpty == false) || (showEnergy && todo.energyLevel != nil) || todo.size != nil
            || todo.impact != nil || (todo.estimatedMinutes ?? 0) > 0 || todo.dueDate != nil
            || todo.recurrence != nil || todo.reminderAt != nil || todo.noteId != nil
    }

    /// Plain trailing metadata (dates, repeat, reminder), quieter than the chips.
    private func meta(_ text: String, symbol: String? = nil, color: Color = Theme.onSurfaceVariant) -> some View {
        HStack(spacing: 3) {
            if let symbol {
                Image(systemName: symbol).font(.system(size: 9, weight: .semibold))
            }
            Text(text).font(Theme.font(size: 11))
        }
        .foregroundStyle(color)
        .padding(.vertical, 4)
    }

    static func label(for energy: EnergyLevel) -> String {
        switch energy {
        case .low: "Low"
        case .mediumLow: "Med-Low"
        case .medium: "Medium"
        case .high: "High"
        }
    }

    static func label(for size: TodoSize) -> String {
        switch size {
        case .small: "Small"
        case .medium: "Medium"
        case .large: "Large"
        }
    }
}

/// The small `play.fill` that starts a task from its row: a 28pt sage disc inside a
/// 44pt hit target, mirroring the play affordance on `TodoItem.tsx`.
struct PlayButton: View {
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .fill(Theme.primary.opacity(0.12))
                    .frame(width: 28, height: 28)
                Image(systemName: "play.fill")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(Theme.primary)
                    .offset(x: 1)
            }
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
    }
}

/// Left-aligned wrapping row, like `flex-wrap`. Enough for a handful of chips.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        return place(in: width, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let result = place(in: bounds.width, subviews: subviews)
        for (index, origin) in result.origins.enumerated() {
            subviews[index].place(
                at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y),
                proposal: .unspecified
            )
        }
    }

    private func place(in width: CGFloat, subviews: Subviews) -> (size: CGSize, origins: [CGPoint]) {
        var origins: [CGPoint] = []
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var maxX: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            origins.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            maxX = max(maxX, x - spacing)
        }
        return (CGSize(width: maxX, height: y + rowHeight), origins)
    }
}

#Preview {
    VStack(spacing: 12) {
        TodoRow(todo: Todo(
            title: "Write the iOS README", project: "Tempo", size: .medium,
            energyLevel: .medium, dueDate: Date(), estimatedMinutes: 30
        ))
        TodoRow(todo: Todo(title: "Call the dentist"), onStart: {})
        TodoRow(
            todo: Todo(title: "Renew the car registration", size: .small),
            reason: "Due Friday and it only takes ten minutes, so it fits before work.",
            onStart: {}, onComplete: {}
        )
    }
    .padding()
    .background(Theme.surface)
}
