---
"e2e": patch
---

`toPassVideoReview()` can now review recordings with Gemini: pass the `google` provider from `@ai-sdk/google` and a Gemini 4 model such as `gemini-4-neon`. The clip is sent inside the request, so no file is stored for later deletion.
