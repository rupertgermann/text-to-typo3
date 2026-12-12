# Audit checks

[Decision history](index.md) · [TYPO3 writes](typo3-writes.md) · [Connection changes](connection-changes.md)

## 2026-12-12 · CI version conflict

[Run 49000418274](https://github.com/rupertgermann/text-to-typo3/actions/runs/49000418274) stopped before installation at `rupertgermann/text-to-typo3@055e478`. The workflow requested pnpm 10.15.1 while the manifest pinned 10.34.9. For [#116](https://github.com/rupertgermann/text-to-typo3/issues/116), `rupertgermann/text-to-typo3@eded065` removed the duplicate pnpm pin and read Node 24 from the tracked `.nvmrc`.

## 2026-12-12 · Isolated verification

Early checks for [PR #119](https://github.com/rupertgermann/text-to-typo3/pull/119) needed extra write permissions in linked worktrees. Extracting a `git archive` of the commit into a writable temporary directory kept generated files separate and excluded untracked local settings. The team used disposable fixtures and fake endpoints for [write recovery](typo3-writes.md) and [connection changes](connection-changes.md). A fresh local run at `rupertgermann/text-to-typo3@804b7fe` passed 346 tests.

At that same revision, CI passed installation, lint and type checking. The two catalog tests gave a healthy fake server 50 ms to respond. The [PR run](https://github.com/rupertgermann/text-to-typo3/actions/runs/49001088959) marked it unavailable, while the [push run](https://github.com/rupertgermann/text-to-typo3/actions/runs/49001082888) saw the stalled provider time out before the healthy response.

## 2026-12-12 · Catalog timeout retrospective

Both failures depended on how quickly the runner scheduled a localhost request. For [#116](https://github.com/rupertgermann/text-to-typo3/issues/116), `rupertgermann/text-to-typo3@7973646` stubbed `fetch` in the two catalog tests. The healthy response resolved immediately. The stalled request waited for the route’s real abort signal, and both tests checked for `TimeoutError`. This kept coverage of response ordering and timeouts without changing the app’s deadline.

At `rupertgermann/text-to-typo3@9ee2726`, both the [PR run](https://github.com/rupertgermann/text-to-typo3/actions/runs/49002945418) and the [push run](https://github.com/rupertgermann/text-to-typo3/actions/runs/49002941988) passed.

## 2026-12-12 · SQLite fixtures

For [#106](https://github.com/rupertgermann/text-to-typo3/issues/106), `rupertgermann/text-to-typo3@6c88ce0` made Drizzle use development settings when `NODE_ENV` was unset. Production settings required an explicit choice. An exported `DATABASE_PATH` still won. Each migration test checked which file appeared in a disposable directory with competing settings.

For [#118](https://github.com/rupertgermann/text-to-typo3/issues/118), `rupertgermann/text-to-typo3@15ff0ac` removed the test fixture’s extra migration call. The app already applied migrations on first database access. This kept ordinary test setup on the same path as the app and left CLI selection to the separate migration tests.
