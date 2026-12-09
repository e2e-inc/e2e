---
'@e2e-dev/bidi': patch
---

`route.fetch()` sends a request body that is not UTF-8 text byte for byte, as `@e2e-dev/web` does. The engine sent the body's text, so bytes `01 ff 00` arrived as `01 c3 bf 00` on Chromium and `01 ef bf bd 00` on Firefox. A navigation POST on Chromium whose body the event gives as text, such as a submitted form, still goes as that text's UTF-8 bytes: DevTools does not return the bytes while the request is held (puppeteer#15607). `route.request.postData` is unchanged.
