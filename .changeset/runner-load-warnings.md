---
"e2e": patch
"@e2e-dev/html-reporter": patch
---

Warn in terminal, markdown, and HTML reports when CPU, memory, event loop delay, or container throttling indicates the machine is overloaded for its worker count.

Samples are recorded on `run.systemLoad` in `report.json` (and per shard on `run.merge.shards`).
