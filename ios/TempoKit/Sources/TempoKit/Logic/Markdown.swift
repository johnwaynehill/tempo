import Foundation

/// The Markdown the note editor understands: enough of GFM to style a note while it's being
/// typed. The text itself is never rewritten here; the editor only decorates it.
///
/// All ranges are UTF-16 (`NSRange`), because that is what the text view speaks.
public enum MarkdownBlock: Hashable, Sendable {
    case paragraph
    case heading(level: Int)
    case bullet
    case ordered
    case task(checked: Bool)
    case quote
    case rule
    /// The ``` line that opens or closes a code block.
    case fence
    /// A line inside a code block.
    case code
}

/// One line, without its newline. Ranges are relative to the start of the line, so an
/// unchanged line compares equal wherever it moves to.
public struct MarkdownLine: Hashable, Sendable {
    public var text: String
    public var block: MarkdownBlock
    /// The `#`s, the bullet or number, or the `>`. Empty when the block has none.
    public var marker: NSRange
    /// The `[ ]` of a task.
    public var checkbox: NSRange?
    /// Where the line's own text starts, after any marker and its space.
    public var contentStart: Int

    public var length: Int { (text as NSString).length }
    public var content: NSRange { NSRange(location: contentStart, length: length - contentStart) }
    public var isContentBlank: Bool {
        (text as NSString).substring(from: contentStart).trimmingCharacters(in: .whitespaces).isEmpty
    }
}

public struct MarkdownSpan: Hashable, Sendable {
    public enum Kind: Hashable, Sendable {
        case bold, italic, strikethrough, code, link, hashtag, escape
    }

    public var kind: Kind
    /// Relative to the start of the line, like `MarkdownLine`'s ranges. Includes the syntax.
    public var range: NSRange
    /// The syntax characters: what a rendered line hides.
    public var syntax: [NSRange]
}

/// A change to make to the text, and where the selection goes afterwards.
public struct MarkdownEdit: Hashable, Sendable {
    public var range: NSRange
    public var replacement: String
    public var selection: NSRange

    public init(range: NSRange, replacement: String, selection: NSRange) {
        self.range = range
        self.replacement = replacement
        self.selection = selection
    }

    public func applied(to text: String) -> String {
        (text as NSString).replacingCharacters(in: range, with: replacement)
    }
}

public struct MarkdownDocument: Sendable {
    public let text: String
    public let lines: [MarkdownLine]
    /// Where each line starts in `text`.
    public let starts: [Int]

    public init(_ text: String) {
        self.text = text
        var lines: [MarkdownLine] = []
        var starts: [Int] = []
        var location = 0
        var openFence: String?
        for raw in (text as NSString).components(separatedBy: "\n") {
            let line = Self.parse(raw, openFence: &openFence)
            lines.append(line)
            starts.append(location)
            location += line.length + 1
        }
        self.lines = lines
        self.starts = starts
    }

    /// The line's range in the whole text, without its newline.
    public func range(ofLine index: Int) -> NSRange {
        NSRange(location: starts[index], length: lines[index].length)
    }

    public func lineIndex(at location: Int) -> Int {
        var low = 0
        var high = starts.count - 1
        while low < high {
            let middle = (low + high + 1) / 2
            if starts[middle] <= location { low = middle } else { high = middle - 1 }
        }
        return low
    }

    public func lineIndices(touching selection: NSRange) -> ClosedRange<Int> {
        lineIndex(at: selection.location)...lineIndex(at: NSMaxRange(selection))
    }

    // MARK: Blocks

    private static let fence = regex(#"^[ \t]*(```|~~~)"#)
    private static let heading = regex(#"^ {0,3}(#{1,6})[ \t]+"#)
    private static let rule = regex(#"^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$"#)
    private static let task = regex(#"^[ \t]*([-*+]|\d{1,9}[.)])[ \t]+(\[[ xX]\])(?:[ \t]|$)"#)
    private static let list = regex(#"^[ \t]*([-*+]|\d{1,9}[.)])[ \t]+"#)
    private static let quote = regex(#"^ {0,3}(>)[ \t]?"#)

    private static func parse(_ text: String, openFence: inout String?) -> MarkdownLine {
        let ns = text as NSString
        let full = NSRange(location: 0, length: ns.length)
        func match(_ regex: NSRegularExpression) -> NSTextCheckingResult? {
            regex.firstMatch(in: text, range: full)
        }
        func line(_ block: MarkdownBlock, marker: NSRange? = nil, checkbox: NSRange? = nil, contentStart: Int = 0) -> MarkdownLine {
            MarkdownLine(
                text: text, block: block, marker: marker ?? NSRange(location: 0, length: 0),
                checkbox: checkbox, contentStart: contentStart
            )
        }

        if let m = match(fence) {
            let delimiter = ns.substring(with: m.range(at: 1))
            if openFence == nil {
                openFence = delimiter
                return line(.fence)
            }
            if openFence == delimiter {
                openFence = nil
                return line(.fence)
            }
        }
        if openFence != nil { return line(.code) }

        if let m = match(heading) {
            return line(.heading(level: m.range(at: 1).length), marker: m.range(at: 1), contentStart: m.range.length)
        }
        if match(rule) != nil { return line(.rule) }
        if let m = match(task) {
            let checked = ns.substring(with: m.range(at: 2)) != "[ ]"
            return line(.task(checked: checked), marker: m.range(at: 1), checkbox: m.range(at: 2), contentStart: m.range.length)
        }
        if let m = match(list) {
            let isBullet = m.range(at: 1).length == 1
            return line(isBullet ? .bullet : .ordered, marker: m.range(at: 1), contentStart: m.range.length)
        }
        if let m = match(quote) {
            return line(.quote, marker: m.range(at: 1), contentStart: m.range.length)
        }
        return line(.paragraph)
    }

    fileprivate static func regex(_ pattern: String) -> NSRegularExpression {
        // Patterns are literals in this file, covered by tests.
        try! NSRegularExpression(pattern: pattern)
    }
}

// MARK: - Inline styles

extension MarkdownLine {
    private static let codeOrEscape = MarkdownDocument.regex(#"\\[!-/:-@\[-`{-~]|`[^`]+`"#)
    private static let link = MarkdownDocument.regex(#"(?<!!)\[([^\[\]]+)\]\([^()\s]+(?:[ \t]+"[^"]*")?\)"#)
    private static let bold = MarkdownDocument.regex(#"(\*\*|__)(?=\S)(.+?)(?<=\S)\1(?!\*)"#)
    private static let strikethrough = MarkdownDocument.regex(#"(~~)(?=\S)(.+?)(?<=\S)~~"#)
    private static let starItalic = MarkdownDocument.regex(#"(?<!\*)(\*)(?=[^\s*])(.+?)(?<=[^\s*])\*(?!\*)"#)
    private static let underscoreItalic = MarkdownDocument.regex(#"(?<![\w_])(_)(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w_])"#)
    /// The same tags as `NoteEditorView.extractHashtags` (and `src/lib/hashtags.ts`).
    private static let hashtag = MarkdownDocument.regex(#"(?:^|[\s(])\\?(#\w[\w-]*(?=[\s.,;:!?)}\]]|$)|#\[[^\]]+\])"#)

    /// The inline styles in this line's content. Spans can nest (bold holding italic).
    public var spans: [MarkdownSpan] {
        switch block {
        case .code, .fence, .rule: return []
        default: break
        }

        var spans: [MarkdownSpan] = []
        // Syntax that has been claimed is blanked out here, so later patterns can't reuse it.
        let working = NSMutableString(string: text)
        func blank(_ range: NSRange) {
            working.replaceCharacters(in: range, with: String(repeating: "\u{1}", count: range.length))
        }
        func matches(_ regex: NSRegularExpression, in string: NSString) -> [NSTextCheckingResult] {
            regex.matches(in: string as String, range: content)
        }

        let withoutCode = NSMutableString(string: text)
        for match in matches(Self.codeOrEscape, in: working) {
            let range = match.range
            if (text as NSString).character(at: range.location) == 0x60 { // `
                spans.append(MarkdownSpan(kind: .code, range: range, syntax: [
                    NSRange(location: range.location, length: 1),
                    NSRange(location: NSMaxRange(range) - 1, length: 1),
                ]))
                withoutCode.replaceCharacters(in: range, with: String(repeating: "\u{1}", count: range.length))
            } else {
                spans.append(MarkdownSpan(kind: .escape, range: range, syntax: [NSRange(location: range.location, length: 1)]))
            }
            blank(range)
        }

        for match in matches(Self.link, in: working) {
            let label = match.range(at: 1)
            let open = NSRange(location: match.range.location, length: 1)
            let close = NSRange(location: NSMaxRange(label), length: NSMaxRange(match.range) - NSMaxRange(label))
            spans.append(MarkdownSpan(kind: .link, range: match.range, syntax: [open, close]))
            blank(open)
            blank(close)
        }

        let wrapped: [(NSRegularExpression, MarkdownSpan.Kind)] = [
            (Self.bold, .bold), (Self.strikethrough, .strikethrough),
            (Self.starItalic, .italic), (Self.underscoreItalic, .italic),
        ]
        for (regex, kind) in wrapped {
            for match in matches(regex, in: working) {
                let width = match.range(at: 1).length
                let open = NSRange(location: match.range.location, length: width)
                let close = NSRange(location: NSMaxRange(match.range) - width, length: width)
                spans.append(MarkdownSpan(kind: kind, range: match.range, syntax: [open, close]))
                blank(open)
                blank(close)
            }
        }

        for match in matches(Self.hashtag, in: withoutCode) {
            spans.append(MarkdownSpan(kind: .hashtag, range: match.range(at: 1), syntax: []))
        }
        return spans
    }
}

// MARK: - Editing

extension MarkdownDocument {
    public enum LineStyle: Sendable { case heading, bullet, task, quote }

    /// What Return does in a list, task or quote: starts the next item, or ends the list
    /// when the current item is empty. Nil means a plain newline.
    public func newline(at selection: NSRange) -> MarkdownEdit? {
        guard selection.length == 0 else { return nil }
        let index = lineIndex(at: selection.location)
        let line = lines[index]
        let start = starts[index]
        switch line.block {
        case .bullet, .ordered, .task, .quote: break
        default: return nil
        }
        guard selection.location - start >= line.contentStart else { return nil }

        if line.isContentBlank {
            return MarkdownEdit(range: range(ofLine: index), replacement: "", selection: NSRange(location: start, length: 0))
        }

        let prefix = NSMutableString(string: (line.text as NSString).substring(to: line.contentStart))
        // The checkbox comes after the marker, so change it first to keep both ranges valid.
        if let checkbox = line.checkbox { prefix.replaceCharacters(in: checkbox, with: "[ ]") }
        let marker = (line.text as NSString).substring(with: line.marker)
        if let number = Int(marker.dropLast()) {
            prefix.replaceCharacters(in: line.marker, with: "\(number + 1)\(marker.suffix(1))")
        }
        let inserted = "\n\(prefix)"
        return MarkdownEdit(
            range: selection, replacement: inserted,
            selection: NSRange(location: selection.location + (inserted as NSString).length, length: 0)
        )
    }

    /// Checks or unchecks the task on a line. The text keeps its length, so the selection
    /// stays put.
    public func toggleTask(line index: Int, selection: NSRange) -> MarkdownEdit? {
        guard lines.indices.contains(index), case .task(let checked) = lines[index].block,
              let checkbox = lines[index].checkbox else { return nil }
        return MarkdownEdit(
            range: NSRange(location: starts[index] + checkbox.location + 1, length: 1),
            replacement: checked ? " " : "x", selection: selection
        )
    }

    /// Turns the selected lines into a list, tasks or a quote, or back into plain text when
    /// they already are. Headings step through three levels, then back to plain text.
    public func toggle(_ style: LineStyle, selection: NSRange) -> MarkdownEdit? {
        let indices = lineIndices(touching: selection)
        guard !lines[indices].contains(where: { $0.block == .code || $0.block == .fence }) else { return nil }

        // Blank lines between items stay blank, unless there's nothing else to act on.
        let targets = lines[indices].filter { !$0.text.allSatisfy(\.isWhitespace) }
        let sample = targets.isEmpty ? Array(lines[indices]) : targets
        let marker = Self.marker(for: style, sample: sample)

        let replaced = lines[indices].map { line -> String in
            if !targets.isEmpty, line.text.allSatisfy(\.isWhitespace) { return line.text }
            let ns = line.text as NSString
            let hasMarker = line.marker.length > 0
            let indent = style == .heading ? "" : ns.substring(to: hasMarker ? line.marker.location : Self.indentLength(ns))
            let content = ns.substring(from: hasMarker ? line.contentStart : Self.indentLength(ns))
            return indent + marker + content
        }

        let start = starts[indices.lowerBound]
        let range = NSRange(location: start, length: NSMaxRange(self.range(ofLine: indices.upperBound)) - start)
        let replacement = replaced.joined(separator: "\n")
        let length = (replacement as NSString).length
        let newSelection: NSRange
        if selection.length == 0 {
            // Keep the cursor the same distance from the end of its line.
            let fromEnd = NSMaxRange(range) - selection.location
            newSelection = NSRange(location: start + max(0, length - fromEnd), length: 0)
        } else {
            newSelection = NSRange(location: start, length: length)
        }
        return MarkdownEdit(range: range, replacement: replacement, selection: newSelection)
    }

    private static func marker(for style: LineStyle, sample: [MarkdownLine]) -> String {
        switch style {
        case .heading:
            guard case .heading(let level) = sample[0].block else { return "# " }
            return level < 3 ? String(repeating: "#", count: level + 1) + " " : ""
        case .bullet:
            return sample.allSatisfy { $0.block == .bullet } ? "" : "- "
        case .task:
            return sample.allSatisfy { $0.checkbox != nil } ? "" : "- [ ] "
        case .quote:
            return sample.allSatisfy { $0.block == .quote } ? "" : "> "
        }
    }

    private static func indentLength(_ text: NSString) -> Int {
        var length = 0
        while length < text.length, text.character(at: length) == 0x20 || text.character(at: length) == 0x09 { length += 1 }
        return length
    }

    /// Wraps the selection in `*` or `**`, or unwraps it. With nothing selected, puts the
    /// cursor between a new pair.
    public func toggleWrap(_ delimiter: String, selection: NSRange) -> MarkdownEdit? {
        let ns = text as NSString
        let selected = ns.substring(with: selection)
        guard !selected.contains("\n") else { return nil }
        let width = (delimiter as NSString).length

        // `*` and `**` share a character, so count the run on each side: one is italic, two
        // is bold, three is both.
        let star = (delimiter as NSString).character(at: 0)
        var before = 0
        while selection.location - before > 0, ns.character(at: selection.location - before - 1) == star { before += 1 }
        var after = 0
        while NSMaxRange(selection) + after < ns.length, ns.character(at: NSMaxRange(selection) + after) == star { after += 1 }
        let run = min(before, after)

        if width == 1 ? run % 2 == 1 : run >= width {
            return MarkdownEdit(
                range: NSRange(location: selection.location - width, length: selection.length + width * 2),
                replacement: selected,
                selection: NSRange(location: selection.location - width, length: selection.length)
            )
        }
        return MarkdownEdit(
            range: selection, replacement: delimiter + selected + delimiter,
            selection: NSRange(location: selection.location + width, length: selection.length)
        )
    }

    /// Makes the selection a link and puts the cursor where its address goes. With nothing
    /// selected, the cursor goes where the link's text goes.
    public func insertLink(selection: NSRange) -> MarkdownEdit? {
        let selected = (text as NSString).substring(with: selection)
        guard !selected.contains("\n") else { return nil }
        let replacement = "[\(selected)](https://)"
        let offset = selection.length == 0 ? 1 : (replacement as NSString).length - 1
        return MarkdownEdit(
            range: selection, replacement: replacement,
            selection: NSRange(location: selection.location + offset, length: 0)
        )
    }
}
