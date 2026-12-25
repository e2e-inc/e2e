---
"@e2e-dev/mobile": patch
---

Find a SwiftUI `Menu` with `getByRole('button')` on iOS, and tap the part of a menu in a `List` row that opens it.

On iOS 26, a tap on some menus still fails with `ACTION_FAILED`. In a list row, that replaces a tap that passed and left the menu closed.
