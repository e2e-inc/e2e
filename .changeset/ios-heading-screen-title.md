---
'@e2e-dev/mobile': patch
---

An iOS screen read through the accessibility service, as Revyl's simulators report it, now has a screen title: its first drawn heading when that heading starts in the top third of the screen, since that tree has no navigation bar. Trees from XCTest are unchanged.
