---
'@e2e-dev/mobile-experimental': patch
---

Improve Android `keyboard.dismiss()` reliability: send a second Back when an autocomplete suggestion popup consumed the first Back and `dumpsys input_method` confirms the IME is still shown, and wait briefly for late-autofocusing fields on newly pushed screens.
