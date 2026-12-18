---
"e2e": patch
---

Add experimental `expect(candidate).toHaveVideo()` for prompt-based checks with native video models, plus `compareVideos` for native review or a separate local pixel comparison.

```ts
import { compareVideos } from 'e2e/experimental/video';

// Set E2E_FFMPEG_PATH to an absolute ffmpeg path with ffprobe in the same directory.
const result = await compareVideos({
  reference: { videos: before, startMs: 120 },
  candidate: { videos: after, startMs: 120 },
  durationMs: 2800,
  pixels: { binary: '/absolute/path/to/e2e-video-pixels' },
});
```

[Compare motion](https://e2e.com/docs/visual-testing#compare-motion-experimental)
