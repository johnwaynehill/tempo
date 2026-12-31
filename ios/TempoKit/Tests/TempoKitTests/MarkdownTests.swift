import Foundation
import Testing
@testable import TempoKit

@Suite struct MarkdownTests {
    private func line(_ text: String) -> MarkdownLine { MarkdownDocument(text).lines[0] }

    /// Each span as "kind:text without its syntax".
    private func rendered(_ text: String) -> [String] {
        let line = line(text)
        return line.spans.map { span in
            let shown = NSMutableString(string: text)
            for syntax in span.syntax.sorted(by: { $0.location > $1.location }) {
                shown.deleteCharacters(in: syntax)
            }
            let hidden = span.syntax.reduce(0) { $0 + $1.length }
            return "\(span.kind):" + shown.substring(with: NSRange(location: span.range.location, length: span.range.length - hidden))
        }
    }

    private func caret(_ location: Int) -> NSRange { NSRange(location: location, length: 0) }

    // MARK: Blocks

    @Test func blocks() {
        #expect(line("Plain").block == .paragraph)
        #expect(line("## Two").block == .heading(level: 2))
        #expect(line("#Tag").block == .paragraph)
        #expect(line("- item").block == .bullet)
        #expect(line("* item").block == .bullet)
        #expect(line("12. item").block == .ordered)
        #expect(line("- [ ] todo").block == .task(checked: false))
        #expect(line("  * [x] todo").block == .task(checked: true))
        #expect(line("> quote").block == .quote)
        #expect(line("---").block == .rule)
        #expect(line("***").block == .rule)
        #expect(line("**bold** start").block == .paragraph)
    }

    @Test func taskRanges() {
        let task = line("  - [x] Buy milk")
        #expect(task.marker == NSRange(location: 2, length: 1))
        #expect(task.checkbox == NSRange(location: 4, length: 3))
        #expect(task.contentStart == 8)
    }

    @Test func codeBlocksKeepTheirTextLiteral() {
        let doc = MarkdownDocument("```\n# not a heading\n- **x**\n```\n# heading")
        #expect(doc.lines.map(\.block) == [.fence, .code, .code, .fence, .heading(level: 1)])
        #expect(doc.lines[2].spans.isEmpty)
    }

    @Test func linePositionsAreUTF16() {
        let doc = MarkdownDocument("👋🏽 hi\n\n- b")
        #expect(doc.starts == [0, 8, 9])
        #expect(doc.lineIndex(at: 7) == 0)
        #expect(doc.lineIndex(at: 8) == 1)
        #expect(doc.lineIndices(touching: NSRange(location: 2, length: 8)) == 0...2)
    }

    // MARK: Inline

    @Test func inlineStyles() {
        #expect(rendered("a **b** c") == ["bold:b"])
        #expect(rendered("a *b* c") == ["italic:b"])
        #expect(rendered("a _b_ c") == ["italic:b"])
        #expect(rendered("~~gone~~") == ["strikethrough:gone"])
        #expect(rendered("[site](https://a.co/x_y_z)") == ["link:site"])
        #expect(rendered("`**raw**`") == ["code:**raw**"])
    }

    @Test func boldAndItalicTogether() {
        let spans = line("***both***").spans
        #expect(spans.map(\.kind) == [.bold, .italic])
        #expect(spans[0].range == NSRange(location: 0, length: 10))
        #expect(spans[1].range == NSRange(location: 2, length: 6))
    }

    @Test func leavesOrdinaryTextAlone() {
        #expect(rendered("snake_case_name and 2 * 3 * 4").isEmpty)
        #expect(rendered("a ** b").isEmpty)
    }

    @Test func escapesAndHashtags() {
        #expect(rendered(#"\*not italic\*"#) == ["escape:*", "escape:*"])
        // The web editor escapes a hashtag at the start of a line.
        #expect(rendered(#"\#Tempo"#) == ["escape:#", "hashtag:#Tempo"])
        #expect(rendered("see #Tempo, #[Two Words]") == ["hashtag:#Tempo", "hashtag:#[Two Words]"])
        #expect(rendered("`#no`") == ["code:#no"])
    }

    // MARK: Editing

    private func afterReturn(_ text: String) -> String? {
        MarkdownDocument(text).newline(at: caret((text as NSString).length))?.applied(to: text)
    }

    @Test func returnContinuesLists() {
        #expect(afterReturn("- a") == "- a\n- ")
        #expect(afterReturn("  * a") == "  * a\n  * ")
        #expect(afterReturn("9. a") == "9. a\n10. ")
        #expect(afterReturn("- [x] a") == "- [x] a\n- [ ] ")
        #expect(afterReturn("> a") == "> a\n> ")
        #expect(afterReturn("plain") == nil)
        #expect(afterReturn("```\n- a") == nil)
    }

    @Test func returnOnAnEmptyItemEndsTheList() {
        #expect(afterReturn("- a\n- ") == "- a\n")
        #expect(afterReturn("- [ ] ") == "")
    }

    @Test func returnBeforeTheMarkerIsAPlainNewline() {
        #expect(MarkdownDocument("- a").newline(at: caret(0)) == nil)
    }

    @Test func toggleTask() {
        let doc = MarkdownDocument("x\n- [ ] a")
        let edit = doc.toggleTask(line: 1, selection: caret(1))
        #expect(edit?.applied(to: doc.text) == "x\n- [x] a")
        #expect(edit?.selection == caret(1))
        #expect(MarkdownDocument("- [X] a").toggleTask(line: 0, selection: caret(0))?.applied(to: "- [X] a") == "- [ ] a")
        #expect(doc.toggleTask(line: 0, selection: caret(0)) == nil)
    }

    private func toggled(_ text: String, _ style: MarkdownDocument.LineStyle) -> String? {
        MarkdownDocument(text).toggle(style, selection: NSRange(location: 0, length: (text as NSString).length))?.applied(to: text)
    }

    @Test func lineStyles() {
        #expect(toggled("a", .heading) == "# a")
        #expect(toggled("# a", .heading) == "## a")
        #expect(toggled("### a", .heading) == "a")
        #expect(toggled("a\n\nb", .bullet) == "- a\n\n- b")
        #expect(toggled("- a\n- b", .bullet) == "a\nb")
        #expect(toggled("  - a", .task) == "  - [ ] a")
        #expect(toggled("- [x] a", .task) == "a")
        #expect(toggled("- [ ] a", .bullet) == "- a")
        #expect(toggled("", .task) == "- [ ] ")
        #expect(toggled("```\na", .bullet) == nil)
    }

    @Test func lineStyleKeepsTheCursorInPlace() {
        #expect(MarkdownDocument("abc").toggle(.bullet, selection: caret(1))?.selection == caret(3))
        #expect(MarkdownDocument("- abc").toggle(.bullet, selection: caret(0))?.selection == caret(0))
    }

    @Test func wrapping() {
        let word = MarkdownDocument("a word").toggleWrap("**", selection: NSRange(location: 2, length: 4))
        #expect(word?.applied(to: "a word") == "a **word**")
        #expect(word?.selection == NSRange(location: 4, length: 4))

        let selection = NSRange(location: 2, length: 1)
        #expect(MarkdownDocument("**b**").toggleWrap("**", selection: selection)?.applied(to: "**b**") == "b")
        // Italic on bold text adds a star instead of eating one of bold's.
        #expect(MarkdownDocument("**b**").toggleWrap("*", selection: selection)?.applied(to: "**b**") == "***b***")
        #expect(MarkdownDocument("").toggleWrap("*", selection: caret(0))?.selection == caret(1))
        #expect(MarkdownDocument("a\nb").toggleWrap("*", selection: NSRange(location: 0, length: 3)) == nil)
    }

    @Test func links() {
        let edit = MarkdownDocument("site").insertLink(selection: NSRange(location: 0, length: 4))
        #expect(edit?.applied(to: "site") == "[site](https://)")
        #expect(edit?.selection == caret(15))
    }
}
