---
'@e2e-dev/mobile-experimental': patch
---

Fix `tap()` on a physical iPhone pressing a bar that SwiftUI pins over the bottom of a list with `safeAreaInset`, instead of the node under it. The tap is now refused as covered with `ACTION_FAILED`, and a node that is only partly under the bar takes the tap on the part that shows.
