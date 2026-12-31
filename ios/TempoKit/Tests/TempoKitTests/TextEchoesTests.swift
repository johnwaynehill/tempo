import Testing
@testable import TempoKit

@Suite struct TextEchoesTests {
    @Test func staleValuesAreNotLoaded() {
        var echoes = TextEchoes(loaded: "ov")
        echoes.send("ove")
        echoes.send("over")
        let returned = ["ov", "ove", "ove", "over", "over"].map { echoes.isEcho($0) }
        #expect(returned.allSatisfy { $0 })
    }

    @Test func skippedValuesAreFine() {
        var echoes = TextEchoes(loaded: "")
        for text in ["a", "ab", "abc"] { echoes.send(text) }
        let returned = ["abc", "abc"].map { echoes.isEcho($0) }
        #expect(returned == [true, true])
    }

    @Test func typingAndDeletingTheSameLetter() {
        var echoes = TextEchoes(loaded: "a")
        echoes.send("ab")
        echoes.send("a")
        let returned = ["a", "ab", "a"].map { echoes.isEcho($0) }
        #expect(returned == [true, true, true])
    }

    @Test func textFromElsewhereIsLoaded() {
        var echoes = TextEchoes(loaded: "")
        echoes.send("a")
        let isEcho = echoes.isEcho("Another note")
        #expect(!isEcho)
    }
}
