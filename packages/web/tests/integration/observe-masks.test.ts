import { expect, it } from 'vitest';
import { web } from '../../src/index.ts';
import { testPage, call, openHandle, startWorker, type OpenedHandle, type AnyWorker } from '../helpers/harness.ts';
import { decodePng } from '../helpers/png.ts';

it('withholds an observation whose mask locator gained a match after the masks were resolved, and masks it on the next one', async () => {
  const engine = web({ app: { url: 'http://127.0.0.1/' } });
  let worker: AnyWorker | undefined;
  let opened: OpenedHandle | undefined;
  const operation = call({ signal: new AbortController().signal, timeoutMs: 10_000 });
  try {
    ({ worker } = await startWorker(engine));
    opened = await openHandle(worker);
    const { handle } = opened;
    await handle.navigate({ url: 'about:blank' }, operation);
    const page = await testPage(handle);
    await page.setContent('<body style="margin: 0; background: rgb(255, 255, 255)"><div data-testid="secret" style="position: absolute; top: 0; left: 0; width: 40px; height: 40px; background: rgb(255, 0, 0)"></div></body>');
    await page.evaluate(() => {
      const observer = new MutationObserver((records) => {
        if (!records.some((record) => [...record.addedNodes].some((node) => node instanceof Element && node.hasAttribute('data-e2e-mask')))) return;
        observer.disconnect();
        document.body.insertAdjacentHTML('beforeend', '<div data-testid="secret" style="position: absolute; top: 100px; left: 100px; width: 40px; height: 40px; background: rgb(255, 0, 0)"></div>');
      });
      observer.observe(document.documentElement, { childList: true });
    });
    const options = { pixels: true, masks: { locators: [{ kind: 'query' as const, query: { kind: 'testId' as const, value: { kind: 'string' as const, value: 'secret', exact: true } } }], color: '#00ff00' } };
    const red = (snapshot: { readonly pixels?: { readonly data: Uint8Array } }) => {
      const image = decodePng(snapshot.pixels!.data);
      return [[20, 20], [120, 120]].map(([x, y]) => image.pixelAt(x!, y!).slice(0, 3).join());
    };
    const first = await handle.observe(options, operation);
    expect(first.pixels === undefined ? 'withheld' : red(first)).toBe('withheld');
    const second = await handle.observe(options, operation);
    expect(red(second)).toEqual(['0,255,0', '0,255,0']);
  } finally {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  }
});
