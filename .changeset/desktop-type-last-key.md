---
'@e2e-dev/desktop': patch
---

Typing (`keyboard.type`, `pressSequentially`, and the agent's `type`) now answers only once the app has taken the last key. Before, a read right after it, such as `inputValue()`, could miss the last character.
