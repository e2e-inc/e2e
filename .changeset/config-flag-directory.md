---
"e2e": patch
---

Fix `--config <dir>` failing with Node's "Directory import is not supported" error. It now fails with `CONFIG_NOT_FOUND` and names the config file inside the directory to pass instead.
