/// Tells a text view's own edits, coming back to it late, from text set by someone else.
///
/// A text view wrapped for SwiftUI sends each edit out through a binding, and SwiftUI hands
/// the value back on a later update. While someone types quickly that value is a few letters
/// old, and loading it would undo what they typed since.
public struct TextEchoes: Sendable {
    /// The last value handed back, then every value sent since, oldest first.
    private var sent: [String]

    public init(loaded text: String) {
        sent = [text]
    }

    public mutating func send(_ text: String) {
        if sent.last != text { sent.append(text) }
    }

    /// Whether `text` is one of the view's own values on its way back, so there's nothing to load.
    ///
    /// Takes the oldest match: the same text can be sent twice (type a letter, delete it), and
    /// the values in between may still be on their way.
    public mutating func isEcho(_ text: String) -> Bool {
        guard let index = sent.firstIndex(of: text) else { return false }
        sent.removeFirst(index)
        return true
    }
}
