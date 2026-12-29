---
'@e2e-dev/mobile-experimental': patch
---

Fix the value of sliders and progress bars on Android. A `SeekBar` and a Compose `Slider` now read their position as a plain number (`30`, not `30%` or `30.0`), and a React Native control that sets `accessibilityValue` with a `text` reads that text as its value and its `accessibilityLabel` as its name.
