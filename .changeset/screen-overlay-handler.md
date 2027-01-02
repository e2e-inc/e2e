---
'@e2e-dev/core': patch
'e2e': patch
---

Add [`screen.addHandler()`](https://e2e.com/docs/reference/screen#screen-addhandler) to dismiss recurring overlays before locator actions and assertions.

```ts
const accept = screen.getByRole('button', 'Accept cookies');
screen.addHandler(accept, (button) => button.tap());
```
