---
"e2e": patch
---

Add the experimental `expect(candidate).toPassVideoReview()` matcher, which asks a model that reads video whether a recorded action still meets a prompt next to a reference recording.

```ts
await expect(candidate).toPassVideoReview({
  reference,
  duration: 2800,
  native: {
    provider: openai,
    model: 'gpt-6.3-astra',
    prompt: 'The checkout panel stays visible throughout the transition.',
    allowUnredactedUpload: true,
  },
});
```

[Compare motion](https://e2e.com/docs/visual-testing#compare-motion-experimental)
