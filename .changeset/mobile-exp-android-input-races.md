---
'@e2e-dev/mobile-experimental': patch
---

Fix three cases of Android input reaching the wrong target.

- `tap({ count })` stops when its call is cancelled or times out. A count that can take longer than the timeout fails before the first tap, so raise `timeout` for it.
- `fill()` fails when the focus moves to another field before the text is in. Before, the other field got the text, and the call could still succeed.
- `context.alert()` fails when another alert takes the place of the one it was answering. Before, it could answer the new one.
