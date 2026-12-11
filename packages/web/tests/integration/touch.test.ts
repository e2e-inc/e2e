/** Touchscreen emulation in Chromium through the public `launch(web({ touchscreen }))` API. */
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { web } from '../../src/engine-entry.ts';

const LISTEN = `<script>
  window.events = [];
  window.touchPoints = [];
  window.touchTimes = [];
  window.clickDetails = [];
  window.mousePoints = [];
  document.addEventListener('mousemove', (event) => {
    window.mousePoints.push([Math.round(event.clientX), Math.round(event.clientY)]);
  });
  for (const type of ['touchstart', 'touchmove', 'touchend', 'click', 'dblclick']) {
    document.addEventListener(type, (event) => {
      window.events.push(event.shiftKey ? type + '+shift' : type);
      if (type === 'click') window.clickDetails.push(event.detail);
      if (type === 'touchstart' && event.touches[0]) {
        window.touchPoints.push([Math.round(event.touches[0].clientX), Math.round(event.touches[0].clientY)]);
      }
      if (type === 'touchstart' || type === 'touchend') window.touchTimes.push([type, performance.now()]);
    });
  }
</script>`;

const ROUTES: Record<string, string> = {
  '/': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button>${LISTEN}`,
  '/tall': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:3000px">Tall</button>${LISTEN}`,
  '/tiny': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:10px">Tiny</button>${LISTEN}`,
  '/labelled': `<!doctype html><label><input type="checkbox" style="position:absolute;opacity:0;width:0;height:0;margin:0">Accept</label>${LISTEN}`,
  '/list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:300px"><button>Row</button><div style="height:2000px"></div></div><div style="height:3000px"></div>${LISTEN}`,
  '/blocked-list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:50px"><div style="height:2000px">Row</div></div><div role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Modal</div>${LISTEN}`,
  '/blocked-swipe-start': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:200px;overflow:auto"><div style="height:2000px">Row</div></div><div style="position:fixed;left:0;right:0;top:140px;height:80px;background:rgba(0,0,0,0.5)">Bar</div>${LISTEN}`,
  '/aria-disabled': `<!doctype html><button aria-disabled="true" style="width:120px;height:60px">Direct</button><div aria-disabled="true"><button style="width:120px;height:60px">Inherited</button></div><div data-testid="plain-div" aria-disabled="true" style="width:120px;height:60px">Plain</div>${LISTEN}`,
  '/slotted': `<!doctype html><div id="host"><span>Slotted</span></div>${LISTEN}<script>
    const host = document.getElementById('host');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<button style="width:140px;height:60px"><slot></slot></button>';
  </script>`,
  '/iframe-child': `<!doctype html><style>body{margin:0}</style><button style="position:fixed;left:100px;top:60px;width:60px;height:30px">Inside</button><script>
    window.buttonDblclicks = 0;
    document.querySelector('button').addEventListener('dblclick', () => { window.buttonDblclicks += 1; });
  </script>${LISTEN}`,
  '/iframe-blocked': `<!doctype html><style>body{margin:0}</style><iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe><div style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Overlay</div>`,
  '/iframe-scaled': `<!doctype html><style>body{margin:0}</style><iframe src="/iframe-child" style="position:fixed;left:200px;top:40px;border:0;width:200px;height:120px;transform-origin:0 0;translate:-50% 0;scale:0.5"></iframe>`,
  '/iframe-shadow-scale': `<!doctype html><style>body{margin:0}</style><div id="host" style="transform-origin:0 0;transform:scale(2)"></div><script>
    const root = document.getElementById('host').attachShadow({ mode: 'open' });
    root.innerHTML = '<iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe>';
  </script>`,
  '/iframe-rotate-x': `<!doctype html><style>body{margin:0}</style><iframe src="/iframe-child" style="border:0;width:200px;height:120px;rotate:x 20deg"></iframe>`,
  '/iframe-zoom': `<!doctype html><style>body{margin:0}</style><div style="zoom:2"><iframe src="/iframe-child" style="border:0;width:200px;height:120px"></iframe></div>`,
  '/rerender': `<!doctype html><div id="host"><button aria-label="Like" style="width:120px;height:60px">Like</button></div><script>
    window.clicks = 0;
    document.getElementById('host').addEventListener('click', () => {
      window.clicks += 1;
      document.getElementById('host').innerHTML = '<button aria-label="Like" style="width:120px;height:60px">Liked ' + window.clicks + '</button>';
    });
  </script>`,
  '/moving': `<!doctype html><style>body{margin:0}</style><button id="b" style="position:fixed;left:0;top:0;width:80px;height:40px">Move</button>${LISTEN}<script>
    document.getElementById('b').addEventListener('touchstart', () => {
      document.getElementById('b').style.left = '300px';
    });
  </script>`,
  '/drag': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <script>
      window.drag = [];
      for (const type of ['touchstart', 'touchmove', 'touchend']) {
        document.addEventListener(type, (event) => {
          const touch = event.touches[0] ?? event.changedTouches[0];
          window.drag.push([type, Math.round(touch.clientX), Math.round(touch.clientY)]);
        });
      }
    </script>`,
  '/blocked-drag': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <div role="dialog" style="position:fixed;left:200px;top:0;width:120px;height:120px;background:rgba(0,0,0,0.5)">Cover</div>`,
  '/upload': `<!doctype html><button id="pick">Upload</button><input id="file" type="file" style="display:none">${LISTEN}<script>
    window.uploaded = '';
    document.getElementById('pick').addEventListener('click', () => document.getElementById('file').click());
    document.getElementById('file').addEventListener('change', (e) => { window.uploaded = e.target.files[0]?.name ?? ''; });
  </script>`,
  '/nav': '<a href="/slow">Next</a>',
  '/slow': '<h1>Next</h1>',
  '/form-enter': `<!doctype html><form action="/next"><label>Password <input name="pw" value="abc"></label></form>`,
  '/next': '<h1>Submitted</h1>',
  '/short-swipe': `<!doctype html><style>body{margin:0;height:2000px}</style><button style="margin-top:100px;width:120px;height:24px">Short</button><script>
    window.clicks = 0;
    document.querySelector('button').addEventListener('click', () => { window.clicks += 1; });
  </script>`,
  '/popup-opener': `<!doctype html><button onclick="window.open('/popup-close', '_blank')">Open</button>`,
  '/popup-close': `<!doctype html><button id="close-click" onclick="window.close()">CloseClick</button><button id="close-down" onpointerdown="window.close()">CloseDown</button>`,
  '/overflow-clipped': `<!doctype html><style>body{margin:0}</style><div style="height:100px;overflow:auto"><button style="width:120px;height:400px">Clipped</button></div>${LISTEN}`,
  '/iframe-perspective': `<!doctype html><style>body{margin:0}</style><div style="perspective:250px"><iframe style="border:0;width:240px;height:120px;transform:rotateY(45deg)" srcdoc="<style>body{margin:0;display:flex}</style><button style='width:100px;height:60px' onclick='window.hits=(window.hits||[]).concat(&quot;go&quot;)'>Go</button><button style='width:100px;height:60px' onclick='window.hits=(window.hits||[]).concat(&quot;other&quot;)'>Other</button>"></iframe></div>`,
  '/fixed-header': `<!doctype html><style>body{margin:0;height:2000px}#bar{position:fixed;top:0;left:0;width:100%;height:85px;background:rgba(0,0,0,0.5)}#go{margin-top:300px;width:120px;height:40px}</style><div id="bar">Bar</div><button id="go">Go</button>${LISTEN}`,
  '/shift-moves': `<!doctype html><style>body{margin:0}</style><button id="other" style="position:fixed;left:20px;top:20px;width:120px;height:60px">Other</button><button id="go" style="position:fixed;left:20px;top:20px;width:120px;height:60px">Go</button><script>
    window.hits = [];
    document.addEventListener('keydown', (e) => { if (e.key === 'Shift') document.getElementById('go').style.left = '220px'; });
    for (const id of ['go', 'other']) {
      document.getElementById(id).addEventListener('click', (e) => {
        window.hits.push(id + (e.ctrlKey ? '+ctrl' : '') + (e.shiftKey ? '+shift' : ''));
      });
    }
  </script>`,
  '/visibility-edge': `<!doctype html><style>body{margin:0}</style><button style="display:contents"><span>Contents</span></button><button id="hidden-parent" style="visibility:hidden"><span style="visibility:visible">Inner</span></button>${LISTEN}`,
};

describe('web({ touchscreen })', () => {
  const server = createServer((request, response) => {
    void (async () => {
      const pathname = (request.url ?? '/').split('?')[0] ?? '/';
      if (pathname === '/slow') await sleep(400);
      if (pathname === '/iframe-below-fold') {
        const port = (server.address() as { port: number }).port;
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html><style>body{margin:0}</style><div style="height:1500px"></div><iframe src="http://localhost:${port}/iframe-child" style="border:0;width:200px;height:120px"></iframe>`);
        return;
      }
      const html = ROUTES[pathname];
      response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
      response.end(html ?? 'not found');
    })();
  });

  let url = '';
  let touchHost: Awaited<ReturnType<typeof launch<ReturnType<typeof web>>>>;
  let defaultHost: Awaited<ReturnType<typeof launch<ReturnType<typeof web>>>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    url = `http://127.0.0.1:${address.port}`;
    touchHost = await launch(web({ touchscreen: true }), { app: { url }, handleSignals: false });
    defaultHost = await launch(web(), { app: { url }, handleSignals: false });
  }, 60_000);

  afterAll(async () => {
    await touchHost?.close();
    await defaultHost?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function runTouch(
    route: string,
    act: (session: Awaited<ReturnType<typeof touchHost.newSession>>) => Promise<void>,
  ): Promise<string[]> {
    await using session = await touchHost.newSession();
    await session.app.open(route);
    await act(session);
    return await session.screen.evaluate<string[]>('window.events');
  }

  it('taps a node with touch events followed by click', async () => {
    const events = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap();
    });
    expect(events).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('uses touch events for tap(), check(), and uncheck() on a label-backed checkbox', async () => {
    const events = await runTouch('/labelled', async ({ screen }) => {
      const checkbox = screen.getByRole('checkbox', 'Accept');
      await checkbox.check();
      expect(await checkbox.isChecked()).toBe(true);
      await checkbox.uncheck();
      expect(await checkbox.isChecked()).toBe(false);
    });
    expect(events.filter((e) => e === 'touchstart').length).toBe(2);
    expect(events.filter((e) => e === 'touchend').length).toBe(2);
  });

  it('holds modifiers for touch taps and multi-taps without releasing caller-held modifiers', async () => {
    const singleEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    });
    expect(singleEvents).toEqual(['touchstart+shift', 'touchend+shift', 'click+shift']);

    await using session = await touchHost.newSession();
    await session.app.open('/');
    await session.context.keyboard.down('Shift');
    try {
      await session.screen.getByRole('button', 'Go').doubleTap({ modifiers: ['Shift'] });
      await session.screen.tapAt({ x: 50, y: 30 });
    } finally {
      await session.context.keyboard.up('Shift');
    }
    const events = await session.screen.evaluate<string[]>('window.events');
    expect(events.filter((e) => e === 'touchstart+shift')).toHaveLength(3);
    expect(events.filter((e) => e === 'click+shift')).toHaveLength(3);

    // A chord press (`Shift+a`) releases Shift; a following modified doubleTap must press Shift again.
    await session.app.open('/');
    await session.context.keyboard.down('Shift');
    await session.context.keyboard.press('Shift+a');
    await session.screen.getByRole('button', 'Go').doubleTap({ modifiers: ['Shift'] });
    const afterChord = await session.screen.evaluate<string[]>('window.events');
    expect(afterChord.filter((e) => e === 'touchstart+shift')).toHaveLength(2);
    expect(afterChord.filter((e) => e === 'click+shift')).toHaveLength(2);

    // A character-press chord (`Shift+é`) also releases Shift; a following modified doubleTap must press Shift again.
    await session.app.open('/');
    await session.context.keyboard.down('Shift');
    await session.screen.getByRole('button', 'Go').press('Shift+é');
    await session.screen.getByRole('button', 'Go').doubleTap({ modifiers: ['Shift'] });
    const afterCharChord = await session.screen.evaluate<string[]>('window.events');
    expect(afterCharChord.filter((e) => e === 'touchstart+shift')).toHaveLength(2);
    expect(afterCharChord.filter((e) => e === 'click+shift')).toHaveLength(2);

    // Holding Shift carries through to CDP touch gestures like longPress().
    await session.app.open('/');
    await session.context.keyboard.down('Shift');
    try {
      await session.screen.getByRole('button', 'Go').longPress({ duration: 100 });
    } finally {
      await session.context.keyboard.up('Shift');
    }
    const holdEvents = await session.screen.evaluate<string[]>('window.events');
    expect(holdEvents.slice(0, 2)).toEqual(['touchstart+shift', 'touchend+shift']);
  });

  it('taps a viewport point and a locator position at the requested coordinates', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/');
    await session.screen.tapAt({ x: 50, y: 30 });
    await session.screen.getByRole('button', 'Go').tap({ position: { x: 12, y: 18 } });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([
      'touchstart', 'touchend', 'click',
      'touchstart', 'touchend', 'click',
    ]);
    expect(await session.screen.evaluate<[number, number][]>('window.touchPoints')).toEqual([[50, 30], [12, 18]]);
  });

  it('keeps emulating touch after app.clearState()', async () => {
    const events = await runTouch('/', async ({ app, screen }) => {
      await app.clearState();
      await app.open('/');
      await screen.getByRole('button', 'Go').tap();
    });
    expect(events).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('sends settled touch swipes for element and viewport swipes without moving the mouse', async () => {
    const events = await runTouch('/list', async ({ screen, context }) => {
      await context.mouse.move(10, 10);
      await screen.evaluate('window.mousePoints = []');
      await screen.getByRole('list').swipe({ direction: 'down' });
      const [listTop, pageTopBefore, movesAfterList] = await screen.evaluate<[number, number, [number, number][]]>(
        '[document.querySelector(\'[role="list"]\')?.scrollTop ?? 0, window.scrollY, window.mousePoints]',
      );
      expect(listTop).toBeGreaterThan(0);
      expect(pageTopBefore).toBe(0);
      // Blink can synthesize a hover-refresh mousemove at the existing pointer position during scroll,
      // but the pointer itself must never move away from (10, 10) toward the swiped list.
      expect(movesAfterList.every(([x, y]) => x === 10 && y === 10)).toBe(true);

      await screen.swipe({ direction: 'down' });
      const scrollAfter = await screen.evaluate<number>('window.scrollY');
      expect(scrollAfter).toBeGreaterThan(0);
      await sleep(150);
      expect(await screen.evaluate<number>('window.scrollY')).toBe(scrollAfter);
      const movesAfterPage = await screen.evaluate<[number, number][]>('window.mousePoints');
      expect(movesAfterPage.every(([x, y]) => x === 10 && y === 10)).toBe(true);
    });
    expect(events).toContain('touchmove');
  });

  it('refuses a touch swipe when an overlay covers the element or there is not enough room to pan', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/blocked-list');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 300 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('intercepts pointer events'),
    });

    await session.app.open('/blocked-swipe-start');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 300 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('intercepts pointer events'),
    });

    await session.app.open('/tiny');
    await expect(session.screen.getByRole('button', 'Tiny').swipe({ direction: 'down', timeout: 600 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('not enough visible room'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);

    await session.app.open('/');
    await expect(
      session.screen.swipe({ from: { x: 50, y: 50 }, to: { x: 51, y: 50 }, duration: 100 }),
    ).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('too short'),
    });
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual([]);
  });

  it('sends repeated touch taps and dblclick for doubleTap(), tap({ count }), and screen.doubleTapAt() with accurate click details', async () => {
    {
      await using session = await touchHost.newSession();
      await session.app.open('/');
      await session.screen.getByRole('button', 'Go').doubleTap();
      const doubleEvents = await session.screen.evaluate<string[]>('window.events');
      expect(doubleEvents).toContain('dblclick');
      expect(doubleEvents.filter((e) => e === 'touchstart')).toHaveLength(2);
      expect(doubleEvents.filter((e) => e === 'touchend')).toHaveLength(2);
      expect(await session.screen.evaluate<number[]>('window.clickDetails')).toEqual([1, 2]);
    }

    const tripleEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ count: 3 });
    });
    expect(tripleEvents.filter((e) => e === 'touchstart')).toHaveLength(3);
    expect(tripleEvents.filter((e) => e === 'touchend')).toHaveLength(3);

    const pointEvents = await runTouch('/', async ({ screen }) => {
      await screen.doubleTapAt({ x: 50, y: 30 });
    });
    expect(pointEvents).toContain('dblclick');
    expect(pointEvents.filter((e) => e === 'touchstart')).toHaveLength(2);
  });

  it('targets the visible part of a tall element for doubleTap() and longPress()', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/tall');
    await session.screen.getByRole('button', 'Tall').doubleTap();
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');
    await session.screen.getByRole('button', 'Tall').longPress({ duration: 100 });
    const points = await session.screen.evaluate<[number, number][]>('window.touchPoints');
    expect(points).toEqual([[100, 360], [100, 360], [100, 360]]);
  });

  it('respects aria-disabled, slotted shadow-DOM targets, and parent overlays over iframes', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/aria-disabled');
    await expect(session.screen.getByRole('button', 'Direct').doubleTap({ timeout: 300 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('not enabled'),
    });
    await expect(session.screen.getByRole('button', 'Inherited').longPress({ duration: 100, timeout: 300 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('not enabled'),
    });
    // A plain <div> with aria-disabled="true" is still considered enabled by Playwright's isEnabled().
    await session.screen.getByTestId('plain-div').doubleTap();
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');

    await session.app.open('/slotted');
    await session.screen.getByRole('button', 'Slotted').doubleTap();
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');

    await session.app.open('/iframe-blocked');
    await expect(
      session.screen.frameLocator('iframe').getByRole('button', 'Inside').doubleTap({ timeout: 800 }),
    ).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('intercepts pointer events'),
    });

    for (const route of ['/iframe-scaled', '/iframe-shadow-scale', '/iframe-rotate-x', '/iframe-zoom']) {
      await session.app.open(route);
      await session.screen.frameLocator('iframe').getByRole('button', 'Inside').doubleTap();
      const hits = await session.screen.evaluate<number>(
        '(document.querySelector("iframe") ?? document.getElementById("host").shadowRoot.querySelector("iframe")).contentWindow.buttonDblclicks',
      );
      expect(hits, route).toBe(1);
    }
  });

  it('does not retry or chase a control that re-renders or moves during doubleTap / multiTap', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/rerender');
    await session.screen.getByLabel('Like').doubleTap();
    expect(await session.screen.evaluate<number>('window.clicks')).toBe(2);

    await session.app.open('/moving');
    await session.screen.getByRole('button', 'Move').tap({ count: 3 });
    expect(await session.screen.evaluate<[number, number][]>('window.touchPoints')).toEqual([[40, 20], [40, 20], [40, 20]]);
  });

  it('dispatches touch hold for longPress() without advancing click detail', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/');
    await session.screen.getByRole('button', 'Go').longPress({ duration: 250 });
    const times = await session.screen.evaluate<[string, number][]>('window.touchTimes');
    expect(times.map(([type]) => type)).toEqual(['touchstart', 'touchend']);
    expect(times[1]![1] - times[0]![1]).toBeGreaterThanOrEqual(220);
    const events = await session.screen.evaluate<string[]>('window.events');
    expect(events.slice(0, 2)).toEqual(['touchstart', 'touchend']);
    expect(events).not.toContain('dblclick');
  });

  it('dispatches touch drag events for dragTo() and path swipe()', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/drag');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    const dragLog = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(dragLog[0]).toEqual(['touchstart', 60, 40]);
    expect(dragLog.some(([type]) => type === 'touchmove')).toBe(true);
    expect(dragLog.at(-1)).toEqual(['touchend', 260, 40]);

    await session.screen.evaluate('window.drag = []');
    await session.screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 100 });
    const swipeLog = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(swipeLog[0]).toEqual(['touchstart', 40, 120]);
    expect(swipeLog.some(([type]) => type === 'touchmove')).toBe(true);
    expect(swipeLog.at(-1)).toEqual(['touchend', 240, 120]);

    await session.app.open('/blocked-drag');
    await expect(
      session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 300 }),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('intercepts pointer events') });
  });

  it('taps a custom file-chooser button with touch events during setInputFiles()', async () => {
    const events = await runTouch('/upload', async ({ screen }) => {
      await screen.getByRole('button', 'Upload').setInputFiles({
        name: 'note.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello'),
      });
      expect(await screen.evaluate<string>('window.uploaded')).toBe('note.txt');
    });
    expect(events.slice(0, 3)).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('keeps click(), click({ position }), click({ count }), and dblclick() as mouse clicks with no touch events', async () => {
    const nodeEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click();
    });
    expect(nodeEvents).toEqual(['click']);

    const positionEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click({ position: { x: 10, y: 10 } });
    });
    expect(positionEvents).toEqual(['click']);

    const dblclickEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').dblclick();
    });
    expect(dblclickEvents).toEqual(['click', 'click', 'dblclick']);

    const multiClickEvents = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click({ count: 3 });
    });
    expect(multiClickEvents).toEqual(['click', 'click', 'dblclick', 'click']);
  });

  it('waits for navigation after click()', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/nav');
    await session.screen.getByRole('link', 'Next').click();
    expect(await session.screen.url()).toBe(`${url}/slow`);
  });

  it('clicks without touch events when touchscreen is not enabled', async () => {
    await using session = await defaultHost.newSession();
    await session.app.open('/');
    await session.screen.getByRole('button', 'Go').tap();
    expect(await session.screen.evaluate<string[]>('window.events')).toEqual(['click']);
  });

  it('allows press(Enter) to submit a form and navigate on default and touchscreen targets', async () => {
    for (const host of [defaultHost, touchHost]) {
      await using session = await host.newSession();
      await session.app.open('/form-enter');
      await session.screen.getByLabel('Password').press('Enter');
      await expect.poll(() => session.screen.url()).toContain('/next?pw=abc');
    }
  });

  it('refuses short touch swipes below Chromium pan slop instead of clicking the control', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/short-swipe');
    await expect(session.screen.getByRole('button', 'Short').swipe({ direction: 'down', timeout: 400 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('not enough visible room'),
    });
    expect(await session.screen.evaluate<number>('window.clicks')).toBe(0);
  });

  it('treats touch gestures that close their own popup tab as succeeded', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/popup-opener');
    const popup1 = await session.context.waitForScreen(() => session.screen.getByRole('button', 'Open').tap());
    await popup1.getByRole('button', 'CloseClick').doubleTap();

    const popup2 = await session.context.waitForScreen(() => session.screen.getByRole('button', 'Open').tap());
    await popup2.getByRole('button', 'CloseDown').longPress({ duration: 200 });
  });

  it('handles overflow-clipped targets, fixed headers, below-the-fold cross-origin iframes, perspective iframes, and visibility rules', async () => {
    await using session = await touchHost.newSession();

    await session.app.open('/overflow-clipped');
    await session.screen.getByRole('button', 'Clipped').doubleTap();
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');
    await session.screen.getByRole('button', 'Clipped').longPress({ duration: 100 });

    await session.app.open('/fixed-header');
    await session.screen.evaluate('window.scrollTo(0, 280)');
    await session.screen.getByRole('button', 'Go').doubleTap({ timeout: 1500 });
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');

    await session.app.open('/iframe-below-fold');
    await session.screen.frameLocator('iframe').getByRole('button', 'Inside').doubleTap();

    await session.app.open('/iframe-perspective');
    await session.screen.frameLocator('iframe').getByRole('button', 'Go').doubleTap();
    expect(await session.screen.evaluate<string[]>('document.querySelector("iframe").contentWindow.hits')).toEqual(['go', 'go']);

    await session.app.open('/visibility-edge');
    await session.screen.getByRole('button', 'Contents').doubleTap();
    expect(await session.screen.evaluate<string[]>('window.events')).toContain('dblclick');
    await expect(session.screen.locator('#hidden-parent').doubleTap({ timeout: 300 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('not visible'),
    });
  });

  it('resolves modified doubleTap after keydown and isolates unrelated caller-held modifiers', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/shift-moves');
    await session.context.keyboard.down('Control');
    try {
      await session.screen.getByRole('button', 'Go').doubleTap({ modifiers: ['Shift'] });
    } finally {
      await session.context.keyboard.up('Control');
    }
    expect(await session.screen.evaluate<string[]>('window.hits')).toEqual(['go+shift', 'go+shift']);
  });
});
