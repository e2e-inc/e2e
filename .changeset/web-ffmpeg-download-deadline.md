---
'@e2e-dev/web': patch
---

Fail video recording with `BROWSER_INSTALL_FAILED` when the ffmpeg download takes longer than 5 minutes, so the next recording starts a fresh download instead of waiting on a stalled one.
