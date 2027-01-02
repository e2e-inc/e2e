---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `boundingBox()`, positioned taps, and element screenshots in Firefox for a stroked SVG shape that is scaled or rotated around its own box with `transform-box: fill-box`, or sits in a group that is. The box was off by an amount that grew with the shape's position.
