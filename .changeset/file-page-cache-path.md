---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act()` and `agent.assert()` recordings of a local `file:` page, such as an Electron `loadFile()` window, going stale in another checkout. A page inside the project is now recorded by its path from the project root, not its absolute path, so committed recordings replay on other machines and in CI.
