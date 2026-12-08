---
'@e2e-dev/bidi': patch
---

`e2e-bidi install [chromium|firefox] [--with-deps] [--only-shell]` installs the engine's pinned browser builds as their own step, in CI or a container image. `--with-deps` installs the system libraries the browsers need on Linux with `apt-get`.
