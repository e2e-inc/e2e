---
'@e2e-dev/mobile-experimental': patch
---

Speed up `clear()` and `fill()` over old text on a physical iPhone or iPad by selecting and deleting it in one step. A password field keeps the keyboard open while it is emptied that way. It still closes for a moment when backspaces have to erase the text, as in a field under the keyboard.
