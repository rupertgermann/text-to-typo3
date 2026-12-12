# Connection changes

[Decision history](index.md) · [TYPO3 writes](typo3-writes.md) · [Audit checks](audit-checks.md)

## 2026-12-12 · Custom provider credentials

Saving a provider could trigger model discovery immediately. For [#101](https://github.com/rupertgermann/text-to-typo3/issues/101), `rupertgermann/text-to-typo3@555b931` kept a saved key only when the provider ID and normalized base URL both matched. A rename or redundant trailing slash preserved the key. A different endpoint cleared it unless the editor supplied a replacement. The settings test checked the credentials received by two fake servers during discovery and chat.

## 2026-12-12 · LM Studio routing

Removing a URL could silently redirect a local model request to OpenAI. For [#102](https://github.com/rupertgermann/text-to-typo3/issues/102), `rupertgermann/text-to-typo3@69e4b45` preserved the LM Studio selection when its URL was missing. Both saving settings and sending a chat required the editor to supply that URL or choose another provider.

At `rupertgermann/text-to-typo3@14c658a`, the composer restored the draft on `missing_lm_studio_url`. A browser check found zero new message rows after rejection. Supplying the URL and resending saved one user message and one local reply.

## 2026-12-12 · Scaffold routing

An explicit MCP URL could send changes to a different site from the one shown to the editor. For [#103](https://github.com/rupertgermann/text-to-typo3/issues/103), `rupertgermann/text-to-typo3@a5bfeee` checked both the shell and development environment files before provisioning. A conflicting site, MCP endpoint, access token or OAuth mode stopped setup and identified the setting by name. Stubbed commands verified that ordinary setup, forced refresh and dry runs left conflicting configurations untouched.

## 2026-12-12 · Local token sign-in

For [#104](https://github.com/rupertgermann/text-to-typo3/issues/104), `rupertgermann/text-to-typo3@83fe7f1` made the proxy, login, logout and protected API routes share one check for a configured credential. A nonblank bearer token or a valid HTTP(S) endpoint with one nonblank `token` query parameter enabled local token mode. A fragment or nested URL containing `token=` could no longer bypass sign-in.

For [#114](https://github.com/rupertgermann/text-to-typo3/issues/114), `rupertgermann/text-to-typo3@ec58021` set the conversation header’s Logout button to submit its form explicitly. The shared button’s default left the form idle.

## 2026-12-12 · Scaffold recovery

For [#115](https://github.com/rupertgermann/text-to-typo3/issues/115), `rupertgermann/text-to-typo3@4b604df` saved credentials and the next step before each provisioning command. After a failure, a rerun reused the credentials and retried that step, so partial changes still warranted inspection. After completion, `--force` refreshed the generated files from saved state without repeating provisioning or hooks.

DDEV rejected a new directory in the project root before Composer ran. At `rupertgermann/text-to-typo3@15cd016`, the scaffold kept the initial checkpoint in `.ddev/.codex-scaffold.json` and moved it to `.codex-scaffold/state.json` after `create-project` succeeded.
