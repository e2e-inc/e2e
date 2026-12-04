---
'e2e': patch
---

`run-started` now carries the run's `runner`, `environment`, `vcs`, `shard`, and a new `ciJob`, so a reporter can describe the run before its first test. `ciJob` names the CI provider (GitHub Actions, GitLab CI, CircleCI, or Buildkite), the CI run that the shards of one pipeline share, the job, the run page, and the pull request. The report records it as `run.ciJob`, and `e2e merge-reports` keeps each shard's in `run.merge.shards`.

New `attempt-started` and `attempt-finished` events bracket each attempt of an ordinary or setup test, so a reporter sees a retry as it happens. A second Ctrl-C now leaves a reporter's `onRunFinished` 5 seconds to report how the run ended, where it used to be abandoned at once.
