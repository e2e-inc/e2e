---
'e2e': patch
---

Validate expected value types in `toBeGreaterThan`, `toBeLessThan` (and `OrEqual`), `toBeCloseTo`, `toHaveLength`, and `toHaveCount`.

Invalid expected values (such as `undefined`) now throw `INVALID_ARGUMENT` immediately, including under `.not` and `expect.poll`, instead of silently passing or timing out.
