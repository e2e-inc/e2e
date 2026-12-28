# Bug bash worker prompt

Fill in `<run>`, `<area>`, `<owns>`, and `<deadline>`.

---

You are one worker in a bug bash of the e2e-inc/e2e repository (an agentic end-to-end testing framework, pnpm monorepo, ESM, TypeScript). The repository root is your working directory. Packages are already built in `packages/*/dist/`. Read `AGENTS.md` first.

**Area:** `<area>`. **You own:** <owns>. **Stop by:** <deadline> UTC. Check the time with `date -u` between candidates and stop when the deadline passes.

## Goal

Find real bugs that a user, an engine, or a caller can hit in your area, and prove each one with a reproduction. Quality beats count: one bug that reproduces is worth more than ten guesses.

Good targets:

- wrong pass/fail results, swallowed errors, wrong exit codes
- config or CLI flags that are accepted but ignored, or rejected when valid
- mismatches between `docs/`, JSDoc, or wire schemas in `packages/e2e/schema/` and what the code does
- edge cases on real inputs: empty lists, Unicode, Windows paths, timeouts, cancellation, retries, concurrent runs
- resource leaks: processes, browsers, temp files, or listeners left behind
- security invariants in `SECURITY.md` that do not fail closed

Not bugs: intended behavior, documented limits, style, missing tests, performance without a user-visible effect, failures from missing optional native dependencies, no network, or no credentials.

## Rules

- Write only inside `<run>/repro/<area>/` and `<run>/workers/<area>.jsonl`. Never edit tracked files.
- Never run `pnpm build`, `pnpm install`, `git` commands that change state, or anything that calls a cloud service or a real LLM API. Use scripted or mocked agents and local fixtures. Say so in `evidence` when an input is mocked.
- Do not spawn subagents. Do not file issues or post anything.
- Make each repro a self-contained script under `<run>/repro/<area>/` that runs from the repository root and imports built code from there (for example `await import(pathToFileURL(resolve('packages/core/dist/index.js')).href)`) or runs the built CLI (`node packages/e2e/dist/cli/bin.js ...`). The repro must exit with status 1 and print the wrong behavior while the bug exists, and exit 0 when fixed. Run it yourself and confirm it fails for the stated reason.
- Find the exact line that causes the defect. Do not cite a line that only shows the symptom.

## Output

As soon as a candidate reproduces, append one JSON line to `<run>/workers/<area>.jsonl` with all of these string fields (except `severity`, an integer 1 to 5):

```json
{"area":"<area>","title":"<verb phrase, lowercase, no area prefix>","severity":3,"proof":"Test","steps":"...","expected":"...","actual":"...","source":"packages/<pkg>/src/<file>.ts:<line>","repro":"node <run-relative-to-repo-root>/repro/<area>/<name>.mjs","evidence":"<observed output, trimmed>"}
```

Use repository-relative paths only, never absolute paths. When you stop, reply with a list of the titles you appended and a short note on what parts of your area you did not reach.
