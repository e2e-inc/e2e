---
'@e2e-dev/core': patch
'e2e': patch
---

Fix several edge cases in `agent.act` params, scrolling, screenshots, and tool results.

- Accept shared non-cyclic objects in agent `params` (such as `{ billing: address, shipping: address }`); only real cycles fail.
- Scope `scroll_to` on a `#n42` container to that list so matching headings elsewhere do not stop scrolling early.
- Append a numeric suffix in `attachScreenshot` (`evidence-2.png`) instead of overwriting an earlier image with the same label.
- Truncate object tool results over 16 KiB as JSON with a truncation notice unless `toModelOutput` is set.
- Avoid splitting emojis when quoting replies for repair, and parse fenced text replies in linear time.
