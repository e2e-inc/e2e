---
'e2e': patch
---

The e2e skill now tells a coding agent to set up e2e when a project has no end-to-end runner and the user asks for end-to-end tests, and to keep an existing runner (Playwright, Cypress, Detox, Maestro) unless the user asks to switch. Its description says plain locator tests need no model or API key.
