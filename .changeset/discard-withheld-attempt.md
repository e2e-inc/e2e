---
"@e2e-dev/core": patch
---

Add support for `video: 'retain-on-failure'` in Chromium field masking. A passing attempt ignores `POLICY_DENIED` if Chromium already discarded the masked video, including when the page did not answer a mask check within 2 seconds. Encoder timeouts and failures still report cleanup errors. You can retry `screen.stopRecording()` when the engine reports a pending stop.

When the engine reports a pending stop during attempt cleanup, the runner retries once to save a recording it needs to keep before closing the session. Recovery preserves the original cleanup error.
