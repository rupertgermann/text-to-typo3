# TYPO3 writes

[Decision history](index.md) · [Chat history](chat-history.md) · [Connection changes](connection-changes.md) · [Audit checks](audit-checks.md)

## 2026-12-12 · Consent across tabs

One tab could enable automatic writes while another still showed them as off. For [#100](https://github.com/rupertgermann/text-to-typo3/issues/100), `rupertgermann/text-to-typo3@0a5fb84` required both the submitting tab and the saved conversation to opt in. A missing or stale opt-in triggered approval. The composer blocked Send and Enter while saving the toggle.

## 2026-12-12 · Recovery after interruption

In [#99](https://github.com/rupertgermann/text-to-typo3/issues/99), TYPO3 could finish a write before the model finished its reply. At `rupertgermann/text-to-typo3@12dc82d`, the server saved an unknown outcome in the assistant message before dispatch and replaced it when the result arrived. If the first save failed, the queue stopped before dispatch. An unknown outcome meant the editor needed to check the workspace before trying again.

The route tests at that revision reopened SQLite through fresh modules at both interruption points. Retry, Edit and Regenerate returned HTTP 409 and the fake server saw one write. Once the first save could happen early, an assistant row alone no longer proved completion. At `rupertgermann/text-to-typo3@193b9d0`, the Stop and deletion tests waited for the queued result or background work instead.

For [#111](https://github.com/rupertgermann/text-to-typo3/issues/111), `rupertgermann/text-to-typo3@bcedf3e` applied Stop and the five-minute timeout to the model request. Aborting the entire stream could lose results from TYPO3. The server stopped new work while still recording replies to writes already sent.

## 2026-12-12 · Evidence of a write

For [#108](https://github.com/rupertgermann/text-to-typo3/issues/108), `rupertgermann/text-to-typo3@9cd9d9c` required a positive record identifier to confirm a `WriteTable` result. A generic `id` counted only alongside a table name. Explicit failures meant rejection, while ambiguous replies required a workspace check.

The file chooser and the chat stream could finish in either order. For [#110](https://github.com/rupertgermann/text-to-typo3/issues/110), `rupertgermann/text-to-typo3@b2d5af4` recorded an unknown outcome before sending a local file. Later chat saves preserved the receipt by upload ID so that reloading could not revive the chooser after dispatch.

## 2026-12-12 · Pending decisions

For [#109](https://github.com/rupertgermann/text-to-typo3/issues/109), `rupertgermann/text-to-typo3@64ecf4c` blocked new turns until the editor resolved outstanding approvals. If a batch already had later messages, the editor could only deny the whole batch against the [latest saved history](chat-history.md). That denial needed no model call or TYPO3 write.

The SDK handled approvals before recording its first model step. For [#113](https://github.com/rupertgermann/text-to-typo3/issues/113), `rupertgermann/text-to-typo3@beff4cd` counted a successful write or a denial at that earlier point so the model could answer in text without another mandatory tool call.

For [#105](https://github.com/rupertgermann/text-to-typo3/issues/105), `rupertgermann/text-to-typo3@1bfc174` extended workspace preview URL redaction to the editor’s approval feedback. Filtering tool inputs and outputs alone left that separate field exposed.
