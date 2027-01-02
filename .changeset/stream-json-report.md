---
'e2e': patch
---

Stream `report.json` writes in chunks instead of building one full-document string in memory, cutting peak RSS and write time on large test suites, and stream `--reporter json` output to avoid V8 string length limits.
