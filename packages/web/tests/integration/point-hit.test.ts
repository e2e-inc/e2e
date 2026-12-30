import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, NodeRef } from '@e2e-dev/core/engine';
import { web } from '../../src/index.ts';
import { testPage, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const AT = (left: number, top: number) => `position: absolute; left: ${String(left)}px; top: ${String(top)}px; width: 200px; height: 40px; margin: 0`;

const DOCUMENT = `
  <style>body { margin: 0 }</style>
  <button id="under" style="${AT(10, 10)}">Delete account</button>
  <div style="position: fixed; left: 0; top: 0; width: 300px; height: 60px; background: #fff">
    <button id="over" style="${AT(10, 10)}">Cancel</button>
  </div>
  <div id="list" style="position: absolute; left: 0; top: 200px; width: 300px; height: 100px; overflow: auto">
    <button id="first" style="display: block; width: 200px; height: 40px">First</button>
    <div style="height: 400px"></div>
  </div>
  <div style="position: absolute; left: 400px; top: 10px; width: 200px; height: 100px">
    <h3 style="margin: 0">Card title</h3>
    <a id="stretched" href="#card" style="position: static">Read more<span style="position: absolute; inset: 0"></span></a>
  </div>
  <div role="button" style="position: absolute; left: 10px; top: 300px; width: 300px; height: 60px">
    <span id="behind" role="checkbox" aria-checked="false" tabindex="0" style="${AT(10, 10)}">Archive</span>
    <button id="front" style="position: absolute; left: 0; top: 0; width: 300px; height: 60px; margin: 0">Open</button>
  </div>
  <iframe id="frame" style="position: absolute; left: 10px; top: 400px; width: 300px; height: 100px; border: 0"
    srcdoc="<button id='framed' style='position: absolute; left: 50px; top: 10px; width: 200px; height: 40px'>Framed</button>"></iframe>
  <div style="position: absolute; left: 160px; top: 400px; width: 200px; height: 100px; background: #fff"></div>
`;

describe('point hit tests on the web engine', () => {
  const engine = web({ app: { url: 'http://127.0.0.1/' } });
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;
  const signal = new AbortController().signal;
  const operation = call({ signal, timeoutMs: 5_000 });

  async function locate(selector: string, frame?: string): Promise<NodeRef> {
    const source: LocatorExpression = { kind: 'custom', type: 'selector', value: selector };
    const [node, ...rest] = await handle.locate(frame === undefined ? source : { kind: 'custom', type: 'frame', value: frame, source }, operation);
    expect(rest).toEqual([]);
    return node!.ref;
  }

  const hits = async (selector: string, x: number, y: number, frame?: string) => handle.isHitAt(await locate(selector, frame), { x, y }, operation);

  beforeAll(async () => {
    ({ worker } = await startWorker(engine));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, operation);
    const page = await testPage(handle);
    await page.setContent(DOCUMENT);
    await page.evaluate(() => {
      document.getElementById('list')!.scrollTop = 60;
    });
  });

  afterAll(async () => {
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  it('reaches the node painted on top at the point, not one an overlay or a scroll clip hides', async () => {
    expect(await hits('#over', 100, 30)).toBe(true);
    expect(await hits('#under', 100, 30)).toBe(false);
    expect(await hits('#first', 100, 160)).toBe(false);
    expect(await hits('#stretched', 500, 80)).toBe(true);
    expect(await hits('#front', 100, 330)).toBe(true);
    expect(await hits('#behind', 100, 330)).toBe(false);
  });

  it('maps the point into a frame and sees what covers the frame', async () => {
    expect(await hits('#framed', 100, 430, '#frame')).toBe(true);
    expect(await hits('#framed', 200, 430, '#frame')).toBe(false);
  });
});
