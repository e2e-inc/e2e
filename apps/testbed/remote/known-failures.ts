/**
 * The tests that fail through `remote()` against the host container, and
 * why: `knownFailures` for the default suite, and `electronKnownFailures`
 * for the Electron testbed's suite. `run.ts` fails a run on any failure not listed
 * here, and on any listed test that passes (unless it is `racy`), so an
 * entry leaves this file in the change that fixes it.
 */
export interface KnownFailure {
  file: string;
  /** The describe titles and the test title, joined with ' > '. */
  title: string;
  reason: string;
  /** Fails only when the runner's OS is not the host's (Linux), as on a Mac with Docker Desktop. */
  crossPlatform?: true;
  /** Passes on some runs and fails on others, so neither result fails the suite. */
  racy?: true;
}

const readsRunnerPlatform =
  'The test picks its shortcuts from process.platform, which is the runner. On a Mac it sends macOS shortcuts to the Linux browser in the container (docs/remote-engines.mdx, Limits). On a Linux runner the test skips itself.';

const appNotReachable =
  'The test requests app.url from the runner process, not from the browser. The app listens on the loopback of the host container, which the runner cannot reach.';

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
  { file: 'tests/controls.e2e.ts', title: 'controls page > restarts promptly through a beforeunload guard, and the app runs its quit handlers', reason: readsHostFiles },
  {
    file: 'tests/controls.e2e.ts',
    title: 'controls page > withholds a window that left the app for a local file from screenshots and observations',
    reason: 'The test writes a file to the runner\'s temporary directory and has the app load it by path. The app is on the host, where there is no such file.',
  },
];
