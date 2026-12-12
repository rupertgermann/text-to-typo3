# TYPO3 writes

[Decision history](index.md) · [Connection changes](connection-changes.md) · [Audit checks](audit-checks.md)

## 2026-12-12 · Consent across tabs

One tab could enable automatic writes while another still showed them as off. For [#100](https://github.com/rupertgermann/text-to-typo3/issues/100), `rupertgermann/text-to-typo3@0a5fb84` required both the submitting tab and the saved conversation to opt in. A missing or stale opt-in triggered approval. The composer blocked Send and Enter while saving the toggle.

## 2026-12-12 · Recovery after interruption

In [#99](https://github.com/rupertgermann/text-to-typo3/issues/99), TYPO3 could finish a write before the model finished its reply. At `rupertgermann/text-to-typo3@12dc82d`, the server saved an unknown outcome in the assistant message before dispatch and replaced it when the result arrived. If the first save failed, the queue stopped before dispatch. An unknown outcome meant the editor needed to check the workspace before trying again.

The route tests at that revision reopened SQLite through fresh modules at both interruption points. Retry, Edit and Regenerate returned HTTP 409 and the fake server saw one write. Once the first save could happen early, an assistant row alone no longer proved completion. At `rupertgermann/text-to-typo3@193b9d0`, the Stop and deletion tests waited for the queued result or background work instead.
