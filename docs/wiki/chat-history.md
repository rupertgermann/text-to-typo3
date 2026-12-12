# Chat history

[Decision history](index.md) · [TYPO3 writes](typo3-writes.md) · [Connection changes](connection-changes.md)

## 2026-12-12 · Replacing an earlier turn

The chat SDK trimmed later messages before sending an edit or retry. For [#107](https://github.com/rupertgermann/text-to-typo3/issues/107), `rupertgermann/text-to-typo3@9556b63` captured the last visible message ID before trimming. Regenerate used its target ID. If the saved conversation had moved on, the server returned HTTP 409 before generation. Refresh kept the draft and attachments even if the original message had disappeared.

For edits that triggered a write, see [recovery after interruption](typo3-writes.md#2026-12-12--recovery-after-interruption).

## 2026-12-12 · Small context windows

Reserving 4,096 tokens for a reply could crowd out a short conversation. For [#112](https://github.com/rupertgermann/text-to-typo3/issues/112), `rupertgermann/text-to-typo3@a5b2868` limited the reserve to one eighth of the window, capped at 4,096. The initial estimate included system instructions and tools. If the latest turn alone exceeded the remaining space, the server rejected it before saving a new message or consuming a [write approval](typo3-writes.md). Subsequent steps rechecked the budget as tool results arrived.

## 2026-12-12 · Search refreshes

For [#117](https://github.com/rupertgermann/text-to-typo3/issues/117), `rupertgermann/text-to-typo3@c6d39c3` discarded a search when its last subscriber left. Returning to that search started a fresh read. When a change arrived before the first result, the active view discarded the outdated response and requested a replacement.
