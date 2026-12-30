---
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Speed up web and Electron tests under the default `trace: 'retain-on-failure'` by no longer reading the screen after every action.

A failed test's trace page keeps its steps, logs, errors, and the screen at failure, plus network requests on web. Set `trace: 'on'`, or a retry mode, to also see how the screen changed after each action.

See [What a trace page holds](https://e2e.com/docs/reference/config#what-a-trace-page-holds).
