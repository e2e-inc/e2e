---
'@e2e-dev/desktop': patch
---

Typing, a whole-window swipe, or a double-click on a node with no ref now fails at once when the window is deeper than `desktop({ maxDepth })` or holds more than 8,000 elements, and the error names that limit and says to raise it; a hover does too past 8,000 elements. Before, typing said no field has keyboard focus, a swipe said nothing scrolls, and a double-click read again until its timeout.
