---
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/core': patch
---

Add opt-in `--result-cache nextjs|nextjs-build` and `--explain` to `e2e run`, plus `resultCache` and `explain` on `run()` from `e2e/runner`, to reuse passing Next.js test results when their inputs stay the same.

Set `app.root` beside `app.command` on a local Chromium target in `@e2e-dev/web` to point to each Next.js app directory. `nextjs` mode reads source files for a dev server and does not save passes from `next start` or other production builds. `nextjs-build` mode reads a `.next` production build and does not save passes from `next dev`.

For each passing test, the cache records Git file hashes of the test, the pages it reaches, their imports, and shared app files, plus package file name lists and `.next` build outputs in `nextjs-build` mode. It also tracks the URL paths each test requests, the env keys the test worker reads, and env values HMAC-hashed with a key under `node_modules/.cache/e2e/`. Requests from test code count for every test in that file. When e2e cannot tell what a test depends on, it fails closed and does not save that test. Changing the e2e version, Node.js version, OS or CPU type, or secrets replaces stored results. Reused results set `cached: true` in `report.json`, and replayed agent steps include `recording` with the recording's SHA-256 hash.

```bash
npx e2e run --result-cache nextjs
npx e2e run --result-cache nextjs-build --explain
```

See [`--result-cache`](https://e2e.com/docs/reference/cli#result-cache).
