---
'@e2e-dev/mobile-experimental': patch
---

Fix a native `anon_inode:sync_file` file-descriptor leak (~1 FD per rendered frame, exhausting the 32,768 FD limit after ~9 minutes of 60 fps animation) in the on-device Android server on Android 15 QPR2+ and Android 16 emulators by awaiting the frame's `SyncFence` before locking the mirror buffer with fence `-1`.
