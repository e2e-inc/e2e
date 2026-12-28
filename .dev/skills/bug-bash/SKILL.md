---
name: bug-bash
description: Run a local, time- or count-boxed bug bash on e2e-inc/e2e with parallel agents, admit only findings that a re-run repro confirms against built packages, and export a local findings report. Use only when a human explicitly invokes $bug-bash or asks to run this workflow; editing or describing the skill does not start it.
disable-model-invocation: true
metadata:
  internal: true
---

# Bug bash

Find as many real, user-hittable bugs as the budget allows, with a reproduction for each one. This version is **local only**: it writes a report under the run directory and never files issues, opens PRs, or posts anywhere. Hand the report to the human.

## 1. Budget and scope

- Default: stop at **50 verified findings or 1 hour**, whichever comes first, with **6 workers** on the default areas below. Explicit conditions replace both defaults. Limits apply to all workers combined.
- `$bug-bash 20 findings` -> `--count 20`. `$bug-bash web and dom for 20m or 10 findings` -> `--scope web,dom --duration 20m --count 10 --workers 2`.
- Other measurable conditions go to `--until "<text>"`. The coordinator judges that text after each admission and stops with `finish --reason`.
- On resume, reuse the same run directory, check `status` and `pending`, and keep the original deadline.

## 2. Prepare

Run from the repository root on a clean, committed checkout (`accept` rejects findings if `HEAD` moves). Then:

```sh
pnpm install --frozen-lockfile && pnpm build
ledger=.dev/skills/bug-bash/scripts/ledger.mjs
run=$(node "$ledger" start --count 50 --duration 1h --workers 6)
node "$ledger" status "$run"
```

Start the clock immediately before exploration. Workers must not run `pnpm build`, `pnpm install`, or anything that writes outside `$run`: they share one checkout.

## 3. Split the work

Give each worker one area. The default areas run with no model, device, or cloud account. Add an opt-in area only when the human asks for it and the machine has what it needs; otherwise list it as not covered. Merge areas when there are fewer workers.

| Area slug | Owns | How to reach it without a model |
|---|---|---|
| `core` | `packages/core`: runner, scheduling, retries, events, timeouts, cache, engine contract | Call built `@e2e-dev/core/engine` helpers; drive `launch` with an engine from `defineEngine` |
| `cli` | `packages/e2e/src/cli`, config loading, `e2e init` scaffolds, flags, exit codes | Run the built CLI on fixture projects in the repro directory |
| `report` | `packages/e2e` reporters, `packages/html-reporter`, `packages/otel`, ai-trace, and `packages/e2e/schema` against what the code emits | Use a mocked engine that returns screenshot and video files, and a fake model that returns canned responses, so attachments and trace spans are written |
| `agent` | built-in agent loop and policy in `packages/core/src/agent` and `packages/e2e`, `packages/acp`, `packages/decision` | Fake AI SDK models and `packages/acp/tests/fixtures/scripted-agent.ts` |
| `dom` | `packages/dom`: in-page reading, locators, visibility, paint | Local headless Chromium against fixture pages; compare with Playwright |
| `web` | `packages/web` (Chromium, Firefox, WebKit) | The built CLI with the web engine against a localhost fixture server |
| `mobile` (opt-in) | `packages/mobile`, `packages/mobile-experimental`, `packages/eas` | Needs a booted simulator or emulator |
| `desktop` (opt-in) | `packages/desktop`, `packages/electron` | Needs the native addon and a desktop session |
| `cloud` (opt-in) | `packages/browserstack`, `packages/testmu`, `packages/e2b`, `packages/argent-cloud`, `packages/kernel`, `packages/notte`, `packages/limrun`, `packages/revyl`, `packages/browser-run`, `packages/lightpanda`, `packages/moli`, `packages/smol`, `packages/github` | Needs accounts, binaries, or network; never use real keys without the human's consent |

Fill in `<run>`, `<area>`, `<owns>`, `<how>`, and `<deadline>` in [references/worker-prompt.md](references/worker-prompt.md). **Launch the workers in the background** (subagents that return immediately), so that you can verify while they work. If the harness has only blocking subagents, launch them all in one batch, verify after they return, and say so in the report. Workers never spawn subagents, edit tracked files, call cloud services, use real LLM API keys, or file issues.

## 4. Verify and admit as candidates arrive

Workers append candidates to `$run/workers/<area>.jsonl`. Repeat until a limit fires or every worker has finished:

```sh
node "$ledger" pending "$run"
```

`pending` prints each candidate not yet reviewed, with a `ref` such as `cli:3`, and the current `stop` value. For each candidate:

1. Re-run the `repro` command from the repository root. It must still show the `actual` behavior.
2. Read the cited `source` line and the owning docs or tests. Reject intended behavior, behavior that matches Playwright or the docs, documented limits, missing optional dependencies, sandbox or network failures, and code-only speculation.
3. Check it against the accepted findings, and set the severity yourself: 1 (cosmetic) to 5 (data loss, wrong pass/fail result, security invariant broken).
4. Admit it, or reject it with the reason:

```sh
node "$ledger" accept "$run" "$run/reviewed.jsonl"
node "$ledger" reject "$run" --ref cli:3 --ref web:1 --reason "matches Playwright keyboard behavior"
```

`reviewed.jsonl` holds the confirmed rows, one line of English JSON each, with the `ref` kept:

```json
{"ref":"cli:1","area":"cli","title":"exit 0 when the config file fails to import","severity":4,"proof":"CLI","steps":"Point e2e run at a config that throws on import.","expected":"Exit non-zero and name the config file.","actual":"Prints the stack and exits 0.","source":"packages/e2e/src/cli/run.ts:120","repro":"node .t3-tmp/bug-bash-20261228-abc/repro/cli/bad-config.mjs","evidence":"exit status 0, stderr: SyntaxError ..."}
```

- `proof`: `Test` (a script or vitest run against built `dist/`) or `CLI` (the built `e2e` binary).
- `source`: a tracked `file:line` where the defect lives.

The ledger rejects missing fields, untracked sources, bad lines, private paths, and credentials. It records a repeated title within an area as a duplicate. When no candidate is pending, wait for a worker to report or finish, never past the deadline. After each admission, check `stop`. When a limit fires, stop the workers and admit nothing more.

## 5. Finish

```sh
node "$ledger" finish "$run"                     # after a limit fires
node "$ledger" finish "$run" --reason "<why>"    # custom condition or early stop
```

This freezes the register and writes `findings.md` (accepted findings, then rejected candidates with reasons, then unreviewed ones), `findings.csv`, and `findings.jsonl` in `$run`. Report the revision, the areas covered and not covered, the stop reason, the accepted and rejected counts, a severity-sorted list of titles, and the path of `findings.md`. Leave the run directory in place.
