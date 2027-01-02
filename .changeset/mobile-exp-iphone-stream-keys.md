---
'@e2e-dev/mobile-experimental': patch
---

Speed up `fill()` and `screen.keyboard.type()` on a physical iPhone or iPad by tapping consecutive on-screen keys 80 ms apart instead of about 280 ms. Secrets and text in password fields still go in one key at a time.
