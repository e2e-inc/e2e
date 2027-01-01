# Security

For full limits and outbound hosts, see [e2e.com/docs/security](https://e2e.com/docs/security) and [e2e.com/docs/reference/security](https://e2e.com/docs/reference/security).

## Reporting a vulnerability

Report suspected vulnerabilities privately through [GitHub security advisories](https://github.com/e2e-inc/e2e/security/advisories/new) or by emailing security@e2e.com. Include the affected version, steps to reproduce, and impact. Any case where a page, model, or committed file gets more authority than this document allows is in scope.

We acknowledge reports within 3 business days and ship a fix or written plan within 30 days. We credit reporters in the advisory unless you ask us not to.

## Supported versions

During `0.x`, only the latest published minor of each package gets security fixes.

## Trust model

e2e runs locally or in CI with your normal OS user permissions, like Node or Playwright. Local session daemons, OAuth tokens, and saved per-run logins are restricted to your OS user.

- **Trusted (same authority as your shell):** test files, config, custom tools and schemas, secret providers, cache stores, engines, services, reporters, committed `.replay.md` recordings, `run_code` in `e2e mcp` / `e2e session`, and coding agents connected through `acp()`. Run untrusted pull requests in isolated CI without secrets or write tokens.
- **Untrusted:** content rendered by the app under test (pages, accessibility trees, logs, screenshots). Built-in agent steps treat app content as evidence rather than host instructions.

## What e2e enforces

1. **Tool-only built-in agents.** In built-in `agent.act()`, `agent.assert()`, `agent.extract()`, and `e2e explore` steps, the model can only call declared, schema-checked tools. Your own custom tools run with whatever authority you give them. JavaScript a model writes never runs in these steps. A `.replay.md` recording is code e2e generates from the tool calls that ran, or code you edited, so it has the authority of a test file: review it like one. It isn't signed, and its checksum only detects edits. Under `acp()`, the connected coding agent's own settings limit what page content can reach.
2. **Opaque secret handles.** The runner resolves registered `Secret` values on fill and never passes them to the model. An agent step can only fill secrets passed to that step, and password secrets only go into password fields. A replay repeats these checks, and a recording never holds a registered secret value.
3. **Local files stay local.** Built-in agent navigation opens only `http:`/`https:` and `about:blank` (plus files inside the app's own directory for `file:` apps, and the configured app link scheme on mobile). Model-driven uploads accept only built-in samples and non-hidden regular files inside the project directory.
4. **An unconfirmed replay action or mutating tool is never repeated.** Once a replayed action or a `mutates: true` project tool in an `agent.act()` step may have gone through without confirming, the runner refuses every further action in that step. The agent continues a stopped replay only when every action so far confirmed and the line that failed sent nothing. Live screen actions that fail uncertainly refuse recording and let the agent inspect the screen and recover.
5. **Scoped transport credentials.** `app.basicAuth` and `app.headers` are sent only to `app.url`'s exact origin and `app.credentialOrigins`, and are dropped when a redirect leaves those origins.
6. **Verified downloads.** Firefox, WebKit, and `ffmpeg` archives downloaded by e2e are checked against pinned SHA-256 hashes before install. Chrome for Testing is version-pinned.
7. **Opt-in video upload.** Experimental `toPassVideoReview()`, added by importing `e2e/experimental/video-review`, sends unmasked video to the provider you pass, only with `allowUnredactedUpload: true`. Use it only on test apps with test data, never in a run that drives a real account: e2e cannot recognize real user data in a recording. It refuses `file:` apps, hosted links, edited recordings, and any process that has declared or learned an app secret. It requests deletion after each review and reports a deletion the provider does not confirm.

## Best-effort hygiene

These help prevent accidental secret leaks, though they are not hard boundaries:

- Framework text output, app logs, and reports replace registered secret values (and their JSON- or URL-encoded forms) known at capture time with `<secret:name>`. Transformed, partial, or truncated values can still slip through, and `server()` process logs are written raw.
- Recorded network and app navigation lines strip URL userinfo, query strings, and fragments, except a hash route such as `#/settings` in a navigation. Traced network logs keep bounded 4xx/5xx response bodies only on retained traces. Unregistered tokens or PII in URL paths and error bodies are not scrubbed.

## Your responsibility

- **App output is your data.** Screenshots, video, downloads, server logs, error bodies, and any secret the app shows on screen can reach your model provider and test artifacts. Use test accounts if you want to avoid exposing real data, and treat artifacts like CI logs.
- **External navigation.** Agents can follow links, redirects, and sign-in flows to other origins with the secrets passed to that step.
- **Browser sandbox on Linux.** Locally launched Chromium runs sandboxed on macOS and Windows, and unsandboxed by default on Linux (enable it with `web({ chromiumSandbox: true })`).
- **Exported storage.** `context.storage.get()` returns plaintext bytes managed by your test code.

## Telemetry

Usage telemetry is on by default. Turn it off with `e2e telemetry disable`, `E2E_TELEMETRY_DISABLED=1`, or `DO_NOT_TRACK=1`. It sends counts and configuration metadata only, never test content, URLs, logs, or credentials. See [e2e.com/docs/telemetry](https://e2e.com/docs/telemetry) for every field (including the hashed project id), or set `E2E_TELEMETRY_DEBUG=1` to inspect events locally.
