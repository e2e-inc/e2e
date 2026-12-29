export interface KnownFailure {
  file: string;
  title: string;
  reason: string;
  crossPlatform?: true;
  racy?: true;
}

const readsRunnerPlatform =
  'The test picks its shortcuts from process.platform, which is the runner. On a Mac it sends macOS shortcuts to the Linux browser in the container (docs/remote-engines.mdx, Limits). On a Linux runner the test skips itself.';

const appNotReachable =
  'The test requests app.url from the runner process, not from the browser. The app listens on the loopback of the host container, which the runner cannot reach.';

const liveTracker =
  'context.trackRequests returns a tracker that lives in the engine: its count is read live, and its filter is called synchronously. Through remote() the tracker is on the host, so reading count throws UNSUPPORTED_CAPABILITY and a filter function is refused (docs/remote-engines.mdx, Limits).';

const timeoutMessage =
  'The test reads the URL pattern from the timeout message. The engine words that message on the host, and the runner\'s own timer for the step runs beside it. Whichever ends first words the error, and the runner\'s names only the step.';

export const knownFailures: readonly KnownFailure[] = [
  {
    file: 'tests/keyboard.e2e.ts',
    title: 'page keyboard > should support MacOS shortcuts',
    reason: readsRunnerPlatform,
    crossPlatform: true,
  },
  {
    file: 'tests/keyboard.e2e.ts',
    title: 'page keyboard > should move around the selection in a contenteditable',
    reason: readsRunnerPlatform,
    crossPlatform: true,
  },
  {
    file: 'tests/keyboard.e2e.ts',
    title: 'page keyboard > should move to the start of the document',
    reason: readsRunnerPlatform,
    crossPlatform: true,
  },
  {
    file: 'tests/route.e2e.ts',
    title: 'page route > should work with redirects for subresources',
    reason:
      'The route handler runs on the runner, and the test reads what it collected right after the navigation returns, before the handler has seen the stylesheet request (docs/remote-engines.mdx, Limits: assert on a handler with a polling assertion).',
  },
  {
    file: 'tests/route.e2e.ts',
    title: 'page route > should contain referer header',
    reason:
      'The test reads what its route handler collected right after the navigation returns, and now and then the navigation returns before the handler has seen the stylesheet request: about one 5 s connection cut in five, and on both attempts on a machine at full load. Not seen on a quiet machine or across 100 ms of latency. The cause is not known yet.',
    racy: true,
  },
  {
    file: 'tests/network.e2e.ts',
    title: 'calls the API at a path joined onto app.baseUrl',
    reason: appNotReachable,
  },
  {
    file: 'tests/network.e2e.ts',
    title: 'calls the API through the request fixture',
    reason: appNotReachable,
  },
  {
    file: 'tests/value-matchers.e2e.ts',
    title: 'the unit-style value matchers run in a test, awaited forms included',
    reason: appNotReachable,
  },
  {
    file: 'tests/context.e2e.ts',
    title: 'context screens > applies a viewport override only to the named client',
    reason: 'The test reads surfaceOf(context), the live CDP surface of a local browser. It is on the host, so the call throws UNSUPPORTED_CAPABILITY on the runner (docs/remote-engines.mdx, Limits).',
  },
  {
    file: 'tests/track-requests.e2e.ts',
    title: 'trackRequests > tracks requests after the action and retains bodies across navigation',
    reason: liveTracker,
  },
  {
    file: 'tests/track-requests.e2e.ts',
    title: 'trackRequests > stops recording on await using disposal and pairs with route({ times })',
    reason: liveTracker,
  },
  {
    file: 'tests/track-requests.e2e.ts',
    title: 'trackRequests > interrupts an in-flight waitFor immediately when a registration filter throws',
    reason: liveTracker,
  },
  {
    file: 'tests/frame-goto.e2e.ts',
    title: 'frame goto > should continue after client redirect',
    reason:
      'The test expects the words "timed out" in the navigation error. The engine words that message on the host, and the runner\'s own timer for the step runs beside it. Whichever ends first words the error, and the runner\'s says the operation exceeded its budget. Seen on CI runners only, not on a quiet machine.',
    racy: true,
  },
  {
    file: 'tests/wait-for-navigation.e2e.ts',
    title: 'page wait for navigation > should respect timeout',
    reason: timeoutMessage,
    racy: true,
  },
  {
    file: 'tests/wait-for-url.e2e.ts',
    title: 'page wait for url > should respect timeout',
    reason: timeoutMessage,
    racy: true,
  },
];

const menuNeedsMac =
  'The test runs when process.platform, which is the runner, is macOS, and the menu bar and native key presses go through a native driver that has no Linux build, so the host in the container answers UNSUPPORTED_CAPABILITY. On a Linux runner the test skips itself.';

const readsHostFiles =
  'The test reads or writes the app\'s data directory with node:fs on the runner. The directory is on the host, and the path names nothing on the runner.';

export const electronKnownFailures: readonly KnownFailure[] = [
  { file: 'tests/menu.e2e.ts', title: 'app.menu > reads the menu bar with each item\'s state and accelerator', reason: menuNeedsMac, crossPlatform: true },
  { file: 'tests/menu.e2e.ts', title: 'app.menu > clicks an item by its path, a string or a RegExp per level, with the window hidden', reason: menuNeedsMac, crossPlatform: true },
  { file: 'tests/menu.e2e.ts', title: 'app.menu > refuses an item that is missing, disabled, opens a submenu, or is not named one way', reason: menuNeedsMac, crossPlatform: true },
  { file: 'tests/menu.e2e.ts', title: 'screen.keyboard.press({ native: true }) > reaches the menu\'s accelerator, which a key sent to the page does not', reason: menuNeedsMac, crossPlatform: true },
  { file: 'tests/menu.e2e.ts', title: 'screen.keyboard.press({ native: true }) > refuses a hidden window, and a shortcut that would quit', reason: menuNeedsMac, crossPlatform: true },
  { file: 'tests/menu.e2e.ts', title: 'screen.keyboard.press({ native: true }) > refuses a view inside a window because the view has no OS window of its own', reason: menuNeedsMac, crossPlatform: true },
  { file: 'tests/fixture.e2e.ts', title: 'app.open > gives the test its data directory before the app runs, and launches on what it put there', reason: readsHostFiles },
  { file: 'tests/controls.e2e.ts', title: 'controls page > saves a download in the attempt\'s own directory, never the user\'s', reason: readsHostFiles },
  { file: 'tests/controls.e2e.ts', title: 'controls page > quits promptly through a beforeunload guard, runs its quit handlers, and reopens in a new process', reason: readsHostFiles },
  {
    file: 'tests/controls.e2e.ts',
    title: 'controls page > reads and screenshots a window that left the app for a local file',
    reason: 'The test writes a file to the runner\'s temporary directory and has the app load it by path. The app is on the host, where there is no such file.',
  },
];
