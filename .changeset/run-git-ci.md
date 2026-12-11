---
'e2e': minor
---

**Breaking:** Rename `run.vcs` to `run.git` and replace `run.environment.ci` with a structured `run.ci` object in reports and `run-started` events.

On GitHub Actions, GitLab CI, CircleCI, and Buildkite, `run.ci` carries `provider`, `runId`, attempt, job, run URL, and pull request metadata (and `{}` on other CIs), with secrets redacted and per-shard metadata preserved in `run.merge.shards`. `run-started` includes `git`, `ci`, `runner`, `environment`, and `shard`.

#### Migration

```diff
- const branch = report.run.vcs?.branch;
- const isCi = report.run.environment.ci;
+ const branch = report.run.git?.branch;
+ const isCi = Boolean(report.run.ci);
```

In `run-started`, `if (event.ci)` continues to work because `ci` is now an object when in CI and omitted otherwise.
