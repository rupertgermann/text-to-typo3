# Audit checks

[Decision history](index.md) · [TYPO3 writes](typo3-writes.md) · [Connection changes](connection-changes.md)

## 2026-12-12 · CI version conflict

[Run 49000418274](https://github.com/rupertgermann/text-to-typo3/actions/runs/49000418274) stopped before installation at `rupertgermann/text-to-typo3@055e478`. The workflow requested pnpm 10.15.1 while the manifest pinned 10.34.9. For [#116](https://github.com/rupertgermann/text-to-typo3/issues/116), `rupertgermann/text-to-typo3@eded065` removed the duplicate pnpm pin and read Node 24 from the tracked `.nvmrc`.

## 2026-12-12 · Isolated verification

Early checks for [PR #119](https://github.com/rupertgermann/text-to-typo3/pull/119) needed extra write permissions in linked worktrees. Extracting a `git archive` of the commit into a writable temporary directory kept generated files separate and excluded untracked local settings. The team used disposable fixtures and fake endpoints for [write recovery](typo3-writes.md) and [connection changes](connection-changes.md). A fresh local run at `rupertgermann/text-to-typo3@804b7fe` passed 346 tests.

At that same revision, CI passed installation, lint and type checking. The two catalog tests gave a healthy fake server 50 ms to respond. The [PR run](https://github.com/rupertgermann/text-to-typo3/actions/runs/49001088959) marked it unavailable, while the [push run](https://github.com/rupertgermann/text-to-typo3/actions/runs/49001082888) saw the stalled provider time out before the healthy response.
