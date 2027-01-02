---
'@e2e-dev/mobile-experimental': patch
---

Strip Chrome's duplicated `<value>, ` prefix from `<input type="range">` slider text on Android (such as `"40, Volume"` -> `"Volume"`) so `getByRole('slider', { name: 'Volume' })` matches by exact accessible name while `inputValue()` still returns `"40"`.
