const KNOWN_BROWSERS: ReadonlySet<string> = new Set(['chromium', 'firefox', 'webkit']);

const BROWSER_ALIASES: ReadonlyMap<string, string> = new Map([
  ['chrome', 'chromium'],
  ['headlesschrome', 'chromium'],
  ['safari', 'webkit'],
]);

export function browserToken(value: string): string {
  const first = value.trim().split(/[\s/]/u, 1)[0]?.toLowerCase() ?? '';
  if (KNOWN_BROWSERS.has(first)) return first;
  return BROWSER_ALIASES.get(first) ?? 'other';
}

export interface BrowserAwareEngine {
  readonly name: string;
  readonly platform: string;
  replayProfile?(): object | undefined;
}

export function configuredBrowser(engine: BrowserAwareEngine): string | undefined {
  if (engine.replayProfile !== undefined) {
    try {
      const profile = engine.replayProfile();
      if (profile !== undefined && typeof profile === 'object' && 'browser' in profile) {
        const browser = (profile as { readonly browser?: unknown }).browser;
        if (typeof browser === 'string') return browserToken(browser);
      }
    } catch {
    }
  }
  if (engine.name === 'web' && engine.platform === 'web') return 'chromium';
  return undefined;
}
