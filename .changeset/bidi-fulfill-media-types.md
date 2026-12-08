---
'@e2e-dev/bidi': patch
---

`route.fulfill({ path })` on a `bidi()` target, and `setInputFiles` on a hosted browser or `connect`, know the media types `@e2e-dev/web` knows for web files, such as `text/vtt` for `.vtt`, `video/mp4`, `audio/mpeg`, `image/avif`, and `font/ttf`. These files were sent as `application/octet-stream`.
