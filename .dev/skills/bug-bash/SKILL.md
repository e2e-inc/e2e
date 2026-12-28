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

- Default: stop at **50 verified findings or 1 hour**, whichever comes first, with up to **8 workers**. Explicit conditions replace both defaults. Limits apply to all workers combined.
- `$bug-bash 20 findings` -> `--count 20`. `$bug-bash web and dom for 20m or 10 findings with 4 agents` -> `--scope web,dom --duration 20m --count 10 --workers 4`.
- Other measurable conditions go to `--until "<text>"`. The coordinator judges that text after each admission and stops with `finish --reason`.
- On resume, reuse the same run directory, check `status` and `workers/*.jsonl`, and keep the original deadline.

## 2. Prepare

Run from the repository root on a clean, committed checkout (`accept` rejects findings if `HEAD` moves). Then:

```sh
pnpm install --frozen-lockfile && pnpm build
ledger=.dev/skills/bug-bash/scripts/ledger.mjs
run=$(node "$ledger" start --count 50 --duration 1h --workers 8)
node "$ledger" status "$run"
```

Start the clock immediately before exploration. Workers must not run `pnpm build`, `pnpm install`, or anything that writes outside `$run`: they share one checkout.

## 3. Split the work

Give each worker one non-overlapping area from this list, narrowed to the requested scope. Merge areas when there are fewer workers.

| Area slug | Owns |
|---|---|
| `core` | `packages/core`: runner, scheduling, retries, events, engine contract |
| `cli` | `packages/e2e/src/cli`, config loading, `e2e init` scaffolds, flags, exit codes |
| `report` | `packages/e2e` reporters, `packages/html-reporter`, `packages/otel`, ai-trace output |
| `agent` | built-in agents and policy in `packages/e2e`, `packages/acp`, `packages/decision`, `packages/smol`, `packages/moli` |
| `dom` | `packages/dom`: in-page reading, locators, visibility, paint |
| `web` | `packages/web` and browser engines (`lightpanda`, `browser-run`, `notte`, `kernel`) |
| `mobile` | `packages/mobile`, `packages/mobile-experimental`, `packages/eas`, `packages/limrun`, `packages/revyl` |
| `desktop` | `packages/desktop`, `packages/electron` |
| `cloud` | `packages/browserstack`, `packages/testmu`, `packages/e2b`, `packages/argent-cloud`, `packages/github` |
| `schema` | `packages/e2e/schema` wire schemas versus what the code emits and accepts |

Spawn workers in parallel with [references/worker-prompt.md](references/worker-prompt.md), filling in `<run>`, `<area>`, `<owns>`, and `<deadline>`. Workers never spawn subagents, edit tracked files, call cloud services, use real LLM API keys, or file issues.

## 4. Verify and admit

Workers append candidates to `$run/workers/<area>.jsonl` as they go. For each candidate, the coordinator:

1. Re-runs the `repro` command from the repository root. It must still show the `actual` behavior. Drop it if it does not.
2. Reads the cited `source` line and the owning docs or tests. Drop intended behavior, documented limits, missing optional dependencies, sandbox or network failures, and code-only speculation.
3. Merges duplicates across areas, keeping the clearest repro.
4. Writes the confirmed rows to `$run/reviewed.jsonl` and admits them:

```sh
node "$ledger" accept "$run" "$run/reviewed.jsonl"
```

Each row is one line of English JSON:

```json
{"area":"cli","title":"exit 0 when the config file fails to import","severity":4,"proof":"CLI","steps":"Point e2e run at a config that throws on import.","expected":"Exit non-zero and name the config file.","actual":"Prints the stack and exits 0.","source":"packages/e2e/src/cli/run.ts:120","repro":"node .t3-tmp/bug-bash-20261228-abc/repro/cli/bad-config.mjs","evidence":"exit status 0, stderr: SyntaxError ..."}
```

- `severity`: 1 (cosmetic) to 5 (data loss, wrong pass/fail result, security invariant broken).
- `proof`: `Test` (a script or vitest run against built `dist/`) or `CLI` (the built `e2e` binary).
- `source`: a tracked `file:line` where the defect lives.

The ledger rejects missing fields, untracked sources, bad lines, private paths, and credentials, and skips repeated titles within an area. After each admission, check `stop`. When a limit fires, tell workers to stop and admit nothing more.

## 5. Finish

```sh
node "$ledger" finish "$run"                     # after a limit fires
node "$ledger" finish "$run" --reason "<why>"    # custom condition or early stop
```

This freezes the register and writes `findings.md`, `findings.csv`, and `findings.jsonl` in `$run`. Report the revision, the areas covered and not covered, the stop reason, the accepted count, a severity-sorted list of titles, and the path of `findings.md`. Leave the run directory in place.
