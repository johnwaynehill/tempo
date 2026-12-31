import SwiftUI
import TempoKit
import UIKit

/// A Markdown editor that formats as you type, like Obsidian's live preview: headings, bold,
/// lists, checkboxes and links look the way they read, and the line you're on shows its
/// Markdown so you can edit it.
///
/// The text view always holds the exact Markdown. Formatting is only attributes, plus
/// `MarkdownDisplay` swapping a bullet or checkbox in as the line is drawn, so nothing here
/// can change what gets saved. Parsing and editing rules live in TempoKit's `Markdown.swift`.
struct MarkdownEditor: UIViewRepresentable {
    @Binding var text: String
    /// Short notes stay this tall, so tapping the space below the text starts editing.
    var minHeight: CGFloat = 320

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView(usingTextLayoutManager: true)
        view.backgroundColor = .clear
        // Grow with the text so only the page scrolls, not the editor inside it.
        view.isScrollEnabled = false
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        // "--" has to stay two dashes for `---` to be a divider.
        view.smartDashesType = .no
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.accessibilityLabel = "Note"
        context.coordinator.attach(to: view)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let coordinator = context.coordinator
        coordinator.text = $text
        let typeSize = context.environment.dynamicTypeSize
        let typeSizeChanged = coordinator.typeSize != typeSize
        coordinator.typeSize = typeSize
        // Not `view.text != text`: mid-typing, `text` can be a few letters behind the view.
        if !coordinator.echoes.isEcho(text) {
            coordinator.load(text)
        } else if typeSizeChanged {
            coordinator.restyleAll()
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        let fitted = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: max(minHeight, fitted.height))
    }
}

extension MarkdownEditor {
    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate, UIGestureRecognizerDelegate {
        var text: Binding<String>
        var typeSize: DynamicTypeSize?
        var echoes = TextEchoes(loaded: "")

        private weak var view: UITextView?
        private let display = MarkdownDisplay()
        private var document = MarkdownDocument("")
        /// Lines showing their Markdown: the ones the selection touches while editing.
        private var active: Set<Int> = []
        private var isEditing = false
        private var isApplyingEdit = false
        private var reveal: Task<Void, Never>?

        init(text: Binding<String>) {
            self.text = text
        }

        func attach(to view: UITextView) {
            self.view = view
            view.delegate = self
            (view.textLayoutManager?.textContentManager as? NSTextContentStorage)?.delegate = display
            view.inputAccessoryView = makeToolbar()

            let tap = UITapGestureRecognizer(target: self, action: #selector(checkboxTapped))
            tap.delegate = self
            view.addGestureRecognizer(tap)
        }

        // MARK: Styling

        func load(_ newText: String) {
            echoes = TextEchoes(loaded: newText)
            view?.text = newText
            restyleAll()
        }

        func restyleAll() {
            guard let view else { return }
            document = MarkdownDocument(view.text)
            active = currentActiveLines()
            restyle(Set(document.lines.indices))
        }

        private func currentActiveLines() -> Set<Int> {
            guard isEditing, let view else { return [] }
            return Set(document.lineIndices(touching: view.selectedRange))
        }

        /// Restyles only the lines that changed, or that the cursor entered or left.
        private func refresh() {
            // Text still being composed (Japanese, dictation) must not be touched.
            guard let view, view.markedTextRange == nil else { return }

            let old = document
            if view.text != old.text { document = MarkdownDocument(view.text) }
            let shared = min(old.lines.count, document.lines.count)
            var prefix = 0
            while prefix < shared, old.lines[prefix] == document.lines[prefix] { prefix += 1 }
            var suffix = 0
            while suffix < shared - prefix,
                  old.lines[old.lines.count - 1 - suffix] == document.lines[document.lines.count - 1 - suffix] { suffix += 1 }

            let shift = document.lines.count - old.lines.count
            let changed = Set(prefix..<(document.lines.count - suffix))
            let wasActive = Set(active.compactMap { index -> Int? in
                if index < prefix { return index }
                return index >= old.lines.count - suffix ? index + shift : nil
            })
            active = currentActiveLines()
            restyle(changed.union(wasActive.symmetricDifference(active)))
        }

        private func restyle(_ indices: Set<Int>) {
            guard let view else { return }
            let style = MarkdownStyle()
            if !indices.isEmpty {
                let storage = view.textStorage
                storage.beginEditing()
                for index in indices {
                    var full = document.range(ofLine: index)
                    if NSMaxRange(full) < storage.length { full.length += 1 } // its newline
                    guard NSMaxRange(full) <= storage.length else { continue }
                    style.apply(to: storage, line: document.lines[index], fullRange: full, showsSyntax: active.contains(index))
                }
                storage.endEditing()
                view.invalidateIntrinsicContentSize()
            }
            // An empty line has no text to take its look from, so it would keep the last one.
            if document.lines[document.lineIndex(at: view.selectedRange.location)].text.isEmpty {
                view.typingAttributes = style.base
            }
        }

        // MARK: UITextViewDelegate

        func textViewDidBeginEditing(_ textView: UITextView) {
            isEditing = true
            refresh()
            revealCursor(after: .milliseconds(350)) // once the keyboard is up
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            isEditing = false
            refresh()
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            // While typing this arrives before `textViewDidChange`, which does the work.
            guard !isApplyingEdit, textView.text == document.text else { return }
            refresh()
        }

        func textViewDidChange(_ textView: UITextView) {
            guard !isApplyingEdit else { return }
            refresh()
            echoes.send(textView.text)
            text.wrappedValue = textView.text
            if isEditing { revealCursor(after: .milliseconds(50)) } // once the new height is laid out
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText: String) -> Bool {
            guard !isApplyingEdit, replacementText == "\n", textView.markedTextRange == nil,
                  let edit = MarkdownDocument(textView.text).newline(at: range) else { return true }
            apply(edit)
            return false
        }

        /// Goes through the text view's own editing, so it can be undone.
        private func apply(_ edit: MarkdownEdit?) {
            guard let edit, let view,
                  let start = view.position(from: view.beginningOfDocument, offset: edit.range.location),
                  let end = view.position(from: start, offset: edit.range.length),
                  let range = view.textRange(from: start, to: end) else { return }
            isApplyingEdit = true
            view.replace(range, withText: edit.replacement)
            view.selectedRange = edit.selection
            isApplyingEdit = false
            textViewDidChange(view)
        }

        /// The page scrolls, not the text view, so keep the cursor in sight ourselves.
        private func revealCursor(after delay: Duration) {
            reveal?.cancel()
            reveal = Task { [weak self] in
                try? await Task.sleep(for: delay)
                guard !Task.isCancelled, let self, let view = self.view, self.isEditing,
                      let end = view.selectedTextRange?.end else { return }
                var ancestor = view.superview
                while let current = ancestor, !(current is UIScrollView) { ancestor = current.superview }
                guard let page = ancestor as? UIScrollView else { return }
                let caret = view.caretRect(for: end).insetBy(dx: 0, dy: -Theme.grid * 2)
                guard !caret.isNull, !caret.isInfinite else { return }
                page.scrollRectToVisible(view.convert(caret, to: page), animated: true)
            }
        }

        // MARK: Checkboxes

        private func taskLine(at point: CGPoint) -> Int? {
            guard let view, let position = view.closestPosition(to: point) else { return nil }
            let index = document.lineIndex(at: view.offset(from: view.beginningOfDocument, to: position))
            // On the line being edited the brackets are text, so a tap there moves the cursor.
            guard !active.contains(index), let checkbox = document.lines[index].checkbox,
                  let start = view.position(from: view.beginningOfDocument, offset: document.starts[index] + checkbox.location),
                  let end = view.position(from: start, offset: checkbox.length),
                  let range = view.textRange(from: start, to: end) else { return nil }
            return view.firstRect(for: range).insetBy(dx: -12, dy: -8).contains(point) ? index : nil
        }

        @objc private func checkboxTapped(_ tap: UITapGestureRecognizer) {
            guard let view, let index = taskLine(at: tap.location(in: view)) else { return }
            apply(document.toggleTask(line: index, selection: view.selectedRange))
            UISelectionFeedbackGenerator().selectionChanged()
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            taskLine(at: touch.location(in: view)) != nil
        }

        /// A tap on a checkbox shouldn't also place the cursor.
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            other is UITapGestureRecognizer
        }

        // MARK: Toolbar

        /// A plain row of equal-width buttons rather than a `UIToolbar`, which moves the ones
        /// that don't fit into a "…" menu.
        private func makeToolbar() -> UIView {
            func button(_ title: String, _ symbol: String, _ action: @escaping @MainActor (Coordinator, UITextView) -> Void) -> UIButton {
                let button = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: symbol)) { [weak self] _ in
                    guard let self, let view = self.view else { return }
                    action(self, view)
                })
                button.accessibilityLabel = title
                button.tintColor = UIColor(Theme.onSurface)
                return button
            }

            let row = UIStackView(arrangedSubviews: [
                button("Heading", "textformat.size") { $0.apply($0.document.toggle(.heading, selection: $1.selectedRange)) },
                button("Bold", "bold") { $0.apply($0.document.toggleWrap("**", selection: $1.selectedRange)) },
                button("Italic", "italic") { $0.apply($0.document.toggleWrap("*", selection: $1.selectedRange)) },
                button("Bulleted list", "list.bullet") { $0.apply($0.document.toggle(.bullet, selection: $1.selectedRange)) },
                button("Checklist", "checklist") { $0.apply($0.document.toggle(.task, selection: $1.selectedRange)) },
                button("Quote", "text.quote") { $0.apply($0.document.toggle(.quote, selection: $1.selectedRange)) },
                button("Link", "link") { $0.apply($0.document.insertLink(selection: $1.selectedRange)) },
                button("Hide keyboard", "keyboard.chevron.compact.down") { $1.resignFirstResponder() },
            ])
            row.distribution = .fillEqually

            let bar = UIView(frame: CGRect(x: 0, y: 0, width: 390, height: 52))
            bar.autoresizingMask = .flexibleWidth
            let glass = UIVisualEffectView(effect: UIGlassEffect())
            glass.cornerConfiguration = .capsule()
            glass.frame = bar.bounds.insetBy(dx: Theme.grid, dy: 4)
            glass.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            bar.addSubview(glass)
            row.frame = glass.contentView.bounds.insetBy(dx: Theme.grid, dy: 0)
            row.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            glass.contentView.addSubview(row)
            return bar
        }
    }
}

// MARK: - Attributes

private extension NSAttributedString.Key {
    /// What to draw instead of the text it covers. Always the same UTF-16 length, so cursor
    /// positions still line up.
    static let markdownDisplay = NSAttributedString.Key("tempo.markdownDisplay")
}

/// Swaps in the bullets and checkboxes marked with `.markdownDisplay` as a line is laid out,
/// leaving the stored text alone.
private final class MarkdownDisplay: NSObject, NSTextContentStorageDelegate {
    func textContentStorage(_ textContentStorage: NSTextContentStorage, textParagraphWith range: NSRange) -> NSTextParagraph? {
        guard let storage = textContentStorage.textStorage else { return nil }
        var swaps: [(range: NSRange, text: String)] = []
        storage.enumerateAttribute(.markdownDisplay, in: range) { value, found, _ in
            if let text = value as? String, (text as NSString).length == found.length {
                swaps.append((NSRange(location: found.location - range.location, length: found.length), text))
            }
        }
        guard !swaps.isEmpty else { return nil }
        let shown = NSMutableAttributedString(attributedString: storage.attributedSubstring(from: range))
        for swap in swaps { shown.replaceCharacters(in: swap.range, with: swap.text) }
        return NSTextParagraph(attributedString: shown)
    }
}

/// How each kind of line and span looks. Mirrors the web editor's styles (`MilkdownEditor.tsx`).
@MainActor
private struct MarkdownStyle {
    private let size = UIFont.preferredFont(forTextStyle: .body).pointSize
    private let text = UIColor(Theme.onSurface)
    private let muted = UIColor(Theme.onSurfaceVariant)
    private let accent = UIColor(Theme.primary)

    // Padded to the length of "[ ]"; U+FE0E keeps the check a plain glyph, not an emoji.
    private static let unchecked = "\u{2610}\u{FE0E}\u{200B}"
    private static let checked = "\u{2611}\u{FE0E}\u{200B}"

    var base: [NSAttributedString.Key: Any] {
        [.font: font(Theme.bodyFamily, size: size, weight: .regular), .foregroundColor: text, .paragraphStyle: paragraph()]
    }

    private func font(_ family: String, size: CGFloat, weight: UIFont.Weight) -> UIFont {
        let descriptor = UIFontDescriptor(fontAttributes: [
            .family: family, .traits: [UIFontDescriptor.TraitKey.weight: weight],
        ])
        return UIFont(descriptor: descriptor, size: size)
    }

    private func paragraph(indent: CGFloat = 0, firstLine: CGFloat = 0, before: CGFloat = 0) -> NSParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.lineSpacing = 4
        style.paragraphSpacing = 4
        style.paragraphSpacingBefore = before
        style.headIndent = indent
        style.firstLineHeadIndent = firstLine
        return style
    }

    func apply(to storage: NSTextStorage, line: MarkdownLine, fullRange: NSRange, showsSyntax: Bool) {
        let start = fullRange.location
        func absolute(_ range: NSRange) -> NSRange { NSRange(location: start + range.location, length: range.length) }
        // Everything up to the line's own text: "## ", "- ", "- [ ] ", "> ".
        let prefix = NSRange(location: 0, length: line.contentStart)
        let content = absolute(line.content)

        storage.setAttributes(base, range: fullRange)
        var hidden: [NSRange] = []

        switch line.block {
        case .paragraph:
            break

        case .heading(let level):
            let scale: CGFloat = switch level {
            case 1: 1.5
            case 2: 1.25
            case 3: 1.1
            default: 1
            }
            storage.addAttributes([
                .font: font(Theme.displayFamily, size: size * scale, weight: level == 1 ? .bold : .semibold),
                .paragraphStyle: paragraph(before: start == 0 ? 0 : Theme.grid),
            ], range: fullRange)
            hidden.append(prefix)

        case .bullet, .ordered:
            storage.addAttribute(.foregroundColor, value: muted, range: absolute(prefix))
            if !showsSyntax, line.block == .bullet {
                storage.addAttribute(.markdownDisplay, value: "\u{2022}", range: absolute(line.marker))
            }
            hang(storage, shown: (line.text as NSString).substring(to: line.contentStart), fullRange: fullRange)

        case .task(let checked):
            guard let checkbox = line.checkbox else { break }
            if showsSyntax {
                hang(storage, shown: (line.text as NSString).substring(to: line.contentStart), fullRange: fullRange)
            } else {
                let box = UIFont.systemFont(ofSize: size * 1.2)
                storage.addAttributes([
                    .markdownDisplay: checked ? Self.checked : Self.unchecked,
                    .font: box, .foregroundColor: checked ? accent : muted,
                ], range: absolute(checkbox))
                conceal(storage, absolute(NSRange(location: line.marker.location, length: checkbox.location - line.marker.location)))
                let indent = (line.text as NSString).substring(to: line.marker.location)
                hang(storage, shown: indent + "\u{2610} ", fullRange: fullRange, font: box)
            }
            if checked {
                storage.addAttributes([
                    .foregroundColor: muted, .strikethroughStyle: NSUnderlineStyle.single.rawValue,
                ], range: content)
            }

        case .quote:
            storage.addAttributes([
                .foregroundColor: muted, .paragraphStyle: paragraph(indent: Theme.grid * 2, firstLine: Theme.grid * 2),
            ], range: fullRange)
            hidden.append(prefix)

        case .rule:
            storage.addAttribute(.foregroundColor, value: UIColor(Theme.outlineVariant), range: fullRange)

        case .fence, .code:
            storage.addAttributes([
                .font: UIFont.monospacedSystemFont(ofSize: size * 0.85, weight: .regular),
                .foregroundColor: line.block == .fence ? muted : text,
                .backgroundColor: UIColor(Theme.surfaceContainerHigh),
            ], range: absolute(NSRange(location: 0, length: line.length)))
        }

        let isHeading = if case .heading = line.block { true } else { false }
        // Bold sets a whole new font, so it goes first and code and italic build on it.
        for span in line.spans.sorted(by: { $0.kind == .bold && $1.kind != .bold }) {
            let range = absolute(span.range)
            switch span.kind {
            case .bold:
                if !isHeading {
                    storage.addAttribute(.font, value: font(Theme.bodyFamily, size: size, weight: .bold), range: range)
                }
            case .italic:
                slant(storage, range)
            case .strikethrough:
                storage.addAttribute(.strikethroughStyle, value: NSUnderlineStyle.single.rawValue, range: range)
            case .code:
                storage.addAttributes([
                    .font: UIFont.monospacedSystemFont(ofSize: size * 0.88, weight: .regular),
                    .backgroundColor: UIColor(Theme.surfaceContainerHigh),
                ], range: range)
            case .link:
                storage.addAttributes([
                    .foregroundColor: accent, .underlineStyle: NSUnderlineStyle.single.rawValue,
                ], range: range)
            case .hashtag:
                storage.addAttribute(.foregroundColor, value: accent, range: range)
            case .escape:
                break
            }
            hidden.append(contentsOf: span.syntax)
        }

        for range in hidden where range.length > 0 {
            // A line that is all syntax ("# " with no title yet) would vanish, so keep it.
            if showsSyntax || line.isContentBlank {
                storage.addAttribute(.foregroundColor, value: muted, range: absolute(range))
            } else {
                conceal(storage, absolute(range))
            }
        }
    }

    /// The bundled Inter has no italic face, so slant whatever font is there. (TextKit 2
    /// ignores `.obliqueness`.)
    private func slant(_ storage: NSTextStorage, _ range: NSRange) {
        var fonts: [(NSRange, UIFont)] = []
        storage.enumerateAttribute(.font, in: range) { value, found, _ in
            if let font = value as? UIFont { fonts.append((found, font)) }
        }
        let matrix = CGAffineTransform(a: 1, b: 0, c: 0.2, d: 1, tx: 0, ty: 0)
        for (found, font) in fonts {
            let slanted = UIFont(descriptor: font.fontDescriptor.withMatrix(matrix), size: font.pointSize)
            storage.addAttribute(.font, value: slanted, range: found)
        }
    }

    /// Text can't be left out of the layout, so it's made too small and clear to see.
    private func conceal(_ storage: NSTextStorage, _ range: NSRange) {
        storage.removeAttribute(.underlineStyle, range: range)
        storage.removeAttribute(.strikethroughStyle, range: range)
        storage.removeAttribute(.backgroundColor, range: range)
        storage.addAttributes([.font: UIFont.systemFont(ofSize: 0.1), .foregroundColor: UIColor.clear], range: range)
    }

    /// Lines up wrapped lines of a list item with its text instead of its bullet.
    private func hang(_ storage: NSTextStorage, shown: String, fullRange: NSRange, font shownFont: UIFont? = nil) {
        let width = (shown as NSString).size(withAttributes: [.font: shownFont ?? font(Theme.bodyFamily, size: size, weight: .regular)]).width
        storage.addAttribute(.paragraphStyle, value: paragraph(indent: ceil(width)), range: fullRange)
    }
}
