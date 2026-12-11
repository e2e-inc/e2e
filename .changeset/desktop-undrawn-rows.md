---
'@e2e-dev/desktop': minor
---

**Breaking:** Stop reading off-screen row contents in macOS lists and tables until scrolled into view.

On macOS 27.2, reading off-screen SwiftUI `List` rows forced lazy construction taking 2-10 seconds per read; reads now take ~150 ms. Off-screen rows still appear as hidden, but `getByText`, `getByTestId`, taps, and `check` no longer reach their contents until brought on screen.

#### Migration

```diff
- await screen.getByText('Row 150').tap();
+ await screen.getByRole('list').scrollUntilVisible(screen.getByText('Row 150'));
+ await screen.getByText('Row 150').tap();
```

See [Visibility](https://e2e.com/docs/reference/desktop#visibility).
