---
'@e2e-dev/mobile-experimental': patch
---

Fix `getByTestId()` on an iOS 26 simulator failing with `LOCATOR_AMBIGUOUS` for a button of a SwiftUI toolbar. iOS lists the view around the button under the same identifier and label, and only the button keeps them now.
