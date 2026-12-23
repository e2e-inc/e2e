---
'@e2e-dev/mobile': patch
---

Show the daemon and client versions in `e2e doctor` when a newer agent-device daemon is already running, or when a daemon of another version holds the session in `AGENT_DEVICE_SESSION`. The failed check explains how to use a separate daemon and no longer suggests stopping the running one.
