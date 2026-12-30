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
- **Runs with that authority, but is steered by the model:** the JavaScript a built-in agent writes for `run_code`. See [Agent code is not sandboxed](#agent-code-is-not-sandboxed).
- **Untrusted:** content rendered by the app under test (pages, accessibility trees, logs, screenshots). Built-in agent steps treat app content as evidence rather than host instructions.

## What e2e enforces

These rules hold for what agent code does through `screen`, `app`, `context`, `expect`, `params`, `secrets`, and `tools`. `services` are your own objects, handed over as they are. They do not confine code that reaches past those names.

1. **One committed action at a time.** Once an action in an `agent.act()` step may have gone through without confirming, or a piece of code acted and then failed, the runner refuses every further action in that step, swipes and mutating tools included. An unconfirmed `Pay` is never pressed twice. A replay that stops follows the same rule, one statement of the `.replay.md` file at a time. The model may do the rest of the step only when every action so far confirmed, the statement that failed sent nothing, recorded actions are still left to run, the replay didn't use `services`, and the file wasn't edited by hand. It's told which actions went through, but the runner can't tell a repeat of a confirmed action from a new one.
2. **Opaque secret handles.** The runner resolves registered `Secret` values on fill. `run_code` and `.replay.md` files get handles without a plaintext accessor, nothing reachable from `screen` or a locator resolves one, and the model sees names only. An agent step can only fill the handles passed to that step, and password secrets only go into password fields, which can't be read back. `screen`, `app`, and `context` in agent code have no `evaluate`, `webMcp`, `addInitScript`, or `unstable_raw`, and no `route`, `trackRequests`, `waitForRequest`, or `waitForResponse`, which could read a submitted password out of a request. A generic secret filled into a plain text field is different: code can read it back when the page exposes it. Code that holds a registered secret value is never saved as a recording.
3. **Local files stay local.** `screen.navigate` in agent code opens only `http:`/`https:` and `about:blank` (plus files inside the app's own directory for `file:` apps, and the configured app link scheme on mobile). Uploads from agent code accept only built-in samples and non-hidden regular files inside the project directory.
4. **Scoped transport credentials.** `app.basicAuth` and `app.headers` are sent only to `app.url`'s exact origin and `app.credentialOrigins`, and are dropped when a redirect leaves those origins.
5. **Verified downloads.** Firefox, WebKit, and `ffmpeg` archives downloaded by e2e are checked against pinned SHA-256 hashes before install. Chrome for Testing is version-pinned.
6. **Opt-in video upload.** Experimental `toPassVideoReview()`, added by importing `e2e/experimental/video-review`, sends unmasked video to the provider you pass, only with `allowUnredactedUpload: true`. Use it only on test apps with test data, never in a run that drives a real account: e2e cannot recognize real user data in a recording. It refuses `file:` apps, hosted links, edited recordings, and any process that has declared or learned an app secret. It requests deletion after each review and reports a deletion the provider does not confirm.

## Agent code is not sandboxed

Built-in agents act by writing JavaScript, which `run_code` runs inside the runner process with your OS permissions. A cached `.replay.md` file runs the same way on later runs. e2e doesn't sandbox either one: like a coding agent in your terminal, the code can reach files, the network, and environment variables, including provider keys and secret values the runner loaded from them.

The model is told to use only the names above and to treat app content as data, but a prompt injection in a hostile page could steer it past that. The container, VM, or CI job is the boundary:

- Run agents against apps you don't trust in an isolated environment that holds no production credentials.
- Give the job only the secrets its tests need, and prefer test accounts.
- Review `.replay.md` changes like test code. They are not signed, and the checksum only detects edits.

## Best-effort hygiene

These help prevent accidental secret leaks, though they are not hard boundaries:

- Framework text output, app logs, and reports replace registered secret values (and their JSON- or URL-encoded forms) known at capture time with `<secret:name>`. Transformed, partial, or truncated values can still slip through, and `server()` process logs are written raw.
- Traced network logs strip URL userinfo, query strings, and fragments, and keep bounded 4xx/5xx response bodies only on retained traces. Unregistered tokens or PII in URL paths and error bodies are not scrubbed.

## Your responsibility

- **App output is your data.** Screenshots, video, downloads, server logs, error bodies, and any secret the app shows on screen can reach your model provider and test artifacts. Use test accounts if you want to avoid exposing real data, and treat artifacts like CI logs.
- **External navigation.** Agents can follow links, redirects, and sign-in flows to other origins with the secrets passed to that step.
- **Browser sandbox on Linux.** Locally launched Chromium runs sandboxed on macOS and Windows, and unsandboxed by default on Linux (enable it with `web({ chromiumSandbox: true })`).
- **Exported storage.** `context.storage.get()` returns plaintext bytes managed by your test code.

## Telemetry

Usage telemetry is on by default. Turn it off with `e2e telemetry disable`, `E2E_TELEMETRY_DISABLED=1`, or `DO_NOT_TRACK=1`. It sends counts and configuration metadata only, never test content, URLs, logs, or credentials. See [e2e.com/docs/telemetry](https://e2e.com/docs/telemetry) for every field (including the hashed project id), or set `E2E_TELEMETRY_DEBUG=1` to inspect events locally.
