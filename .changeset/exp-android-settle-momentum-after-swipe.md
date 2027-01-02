---
'@e2e-dev/mobile-experimental': patch
---

Wait once for 250 ms of quiet (`AFTER_SCROLL`) on the first targeted tap after a swipe on Android so React Native `FlatList` momentum-capture latches and sub-pixel decelerating scrollers do not swallow the tap.
