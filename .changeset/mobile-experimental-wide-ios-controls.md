---
'@e2e-dev/mobile-experimental': patch
---

Fix `tap()` and the other touch actions doing nothing on an iOS control that is wider than the part that takes the touch. A compact `UIDatePicker` stretched across its row now opens its calendar on simulators and iPhones, and a SwiftUI menu `Picker` in a form now opens its menu on an iPhone.
