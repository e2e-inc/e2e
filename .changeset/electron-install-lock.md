---
'@e2e-dev/electron': patch
---

Two runs that start together download the Electron binary once: the second waits for the first, says so, and takes over a lock a killed run left behind. A cancelled run holds the lock until the download it started has exited. A failed download of ffmpeg for video fails with `ELECTRON_INSTALL_FAILED`, as a failed Electron download does, a machine with no ffmpeg on its `PATH` is checked once per run, and an app's `package.json` that starts with a byte order mark is read.
