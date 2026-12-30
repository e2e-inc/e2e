---
'e2e': patch
'@e2e-dev/core': patch
---

Pass `secrets.get(name)` directly in `server()` env, including in an async
env function. The runner resolves it when spawning the child and reports a
failed provider by name without printing its exception. Startup and unexpected
exit messages also mask whole values of four or more characters supplied
through `env` and `inheritEnv`. The server's log file still contains raw output.
