/** Touchscreen emulation in real browsers through the public `launch(bidi({ touchscreen }))` API. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { bidi } from '../../src/engine-entry.ts';

const LISTEN = `<script>
  window.events = [];
  window.touchPoints = [];
  window.clickDetails = [];
  window.mouseMoves = 0;
  window.touchTimes = [];
  // A touch makes Chromium send a mouse move too: only one from the mouse itself counts.
  document.addEventListener('mousemove', (event) => {
    if (!event.sourceCapabilities?.firesTouchEvents) window.mouseMoves += 1;
  });
  for (const type of ['touchstart', 'touchmove', 'touchend', 'click', 'dblclick']) {
    document.addEventListener(type, (event) => {
      window.events.push(event.shiftKey ? type + '+shift' : type);
      if (type === 'click') window.clickDetails.push(event.detail);
      if (type === 'touchstart' || type === 'touchend') window.touchTimes.push(performance.now());
      if (type === 'touchstart' && event.touches[0]) {
        window.touchPoints.push([Math.round(event.touches[0].clientX), Math.round(event.touches[0].clientY)]);
      }
    });
  }
</script>`;

const ROUTES: Record<string, string> = {
  '/': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button>${LISTEN}`,
  '/tall': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:3000px">Tall</button>${LISTEN}`,
  '/tiny': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:10px">Tiny</button>${LISTEN}`,
  '/labelled': `<!doctype html><label><input type="checkbox" style="position:absolute;opacity:0;width:0;height:0;margin:0">Accept</label>${LISTEN}`,
  '/list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:300px"><button>Row</button><div style="height:2000px"></div></div><div style="height:3000px"></div>${LISTEN}`,
  '/footer-list': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:600px;overflow:auto"><div style="height:3000px">Row</div></div><footer style="position:fixed;left:0;right:0;top:450px;height:150px;background:#ccc">Footer</footer>${LISTEN}`,
  '/frame-list': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:300px" srcdoc="<style>body{margin:0}</style><div role='list' aria-label='Inner' style='height:500px;overflow:auto'><div style='height:3000px'>Row</div></div>"></iframe><div style="height:3000px"></div>${LISTEN}`,
  '/tall-frame-list': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:200px" srcdoc="<style>body{margin:0}</style><div style='height:200px;overflow:clip'><div role='list' aria-label='Inner' style='height:900px;overflow:auto'><div style='height:3000px'>Row</div></div></div>"></iframe><div style="height:3000px"></div>${LISTEN}`,
  '/blocked-list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:50px"><div style="height:2000px">Row</div></div><div role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Modal</div>${LISTEN}`,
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
  '/upload': `<!doctype html><button id="pick">Upload</button><input id="file" type="file" style="display:none">${LISTEN}<script>
    window.uploaded = '';
    document.getElementById('pick').addEventListener('click', () => document.getElementById('file').click());
    document.getElementById('file').addEventListener('change', (e) => { window.uploaded = e.target.files[0]?.name ?? ''; });
  </script>`,
};

const TOUCH_PROBE = '[navigator.maxTouchPoints, "ontouchstart" in window, matchMedia("(pointer: coarse)").matches]';

describe('bidi({ touchscreen })', () => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let url = '';
  let touchHost: Awaited<ReturnType<typeof launch<ReturnType<typeof bidi>>>>;
  let defaultHost: Awaited<ReturnType<typeof launch<ReturnType<typeof bidi>>>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    url = `http://127.0.0.1:${address.port}`;
    touchHost = await launch(bidi({ touchscreen: true }), { app: { url }, handleSignals: false });
    defaultHost = await launch(bidi(), { app: { url }, handleSignals: false });
  });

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

  it('reports a touchscreen to the page, after app.clearState() too', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/');
    expect(await session.screen.evaluate(TOUCH_PROBE)).toEqual([1, true, true]);

    await session.app.clearState();
    await session.app.open('/');
    expect(await session.screen.evaluate(TOUCH_PROBE)).toEqual([1, true, true]);
    await session.screen.getByRole('button', 'Go').tap();
    expect(await session.screen.evaluate('window.events')).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('taps, checks, and unchecks a label-backed checkbox with touch events', async () => {
    const events = await runTouch('/labelled', async ({ screen }) => {
      const checkbox = screen.getByRole('checkbox', 'Accept');
      await checkbox.check();
      expect(await checkbox.isChecked()).toBe(true);
      await checkbox.uncheck();
      expect(await checkbox.isChecked()).toBe(false);
    });
    expect(events.filter((e) => e === 'touchstart')).toHaveLength(2);
    expect(events.filter((e) => e === 'touchend')).toHaveLength(2);
  });

  it('holds modifiers for a touch tap', async () => {
    const events = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    });
    expect(events).toEqual(['touchstart+shift', 'touchend+shift', 'click+shift']);
  });

  it('taps a viewport point and a locator position at the requested coordinates', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/');
    await session.screen.tapAt({ x: 50, y: 30 });
    await session.screen.getByRole('button', 'Go').tap({ position: { x: 12, y: 18 } });
    expect(await session.screen.evaluate('window.events')).toEqual(['touchstart', 'touchend', 'click', 'touchstart', 'touchend', 'click']);
    expect(await session.screen.evaluate('window.touchPoints')).toEqual([[50, 30], [12, 18]]);
  });

  it('sends repeated touch taps for doubleTap(), tap({ count }), and screen.doubleTapAt()', async () => {
    {
      await using session = await touchHost.newSession();
      await session.app.open('/');
      await session.screen.getByRole('button', 'Go').doubleTap();
      const events = await session.screen.evaluate<string[]>('window.events');
      expect(events).toContain('dblclick');
      expect(events.filter((e) => e === 'touchstart')).toHaveLength(2);
      expect(await session.screen.evaluate('window.clickDetails')).toEqual([1, 2]);
    }

    const triple = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ count: 3 });
    });
    expect(triple.filter((e) => e === 'touchstart')).toHaveLength(3);

    const point = await runTouch('/', async ({ screen }) => {
      await screen.doubleTapAt({ x: 50, y: 30 });
    });
    expect(point).toContain('dblclick');
    expect(point.filter((e) => e === 'touchstart')).toHaveLength(2);
  });

  it('taps the visible part of a tall element', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/tall');
    await session.screen.getByRole('button', 'Tall').doubleTap();
    expect(await session.screen.evaluate('window.touchPoints')).toEqual([[100, 360], [100, 360]]);
  });

  it('taps one point once for a control that re-renders or moves on the first tap', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/rerender');
    await session.screen.getByLabel('Like').doubleTap();
    expect(await session.screen.evaluate('window.clicks')).toBe(2);

    await session.app.open('/moving');
    await session.screen.getByRole('button', 'Move').tap({ count: 3 });
    expect(await session.screen.evaluate('window.touchPoints')).toEqual([[40, 20], [40, 20], [40, 20]]);
  });

  it('holds a touch for longPress()', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/');
    await session.screen.getByRole('button', 'Go').longPress({ duration: 250 });
    expect((await session.screen.evaluate<string[]>('window.events')).slice(0, 2)).toEqual(['touchstart', 'touchend']);
    const [down, up] = await session.screen.evaluate<[number, number]>('window.touchTimes');
    expect(up - down).toBeGreaterThanOrEqual(180);
  });

  it('scrolls an element and the page with touch swipes, without moving the mouse', async () => {
    const events = await runTouch('/list', async ({ screen }) => {
      await screen.getByRole('list').swipe({ direction: 'down' });
      const [listTop, pageTop, mouseMoves] = await screen.evaluate<[number, number, number]>('[document.querySelector(\'[role="list"]\').scrollTop, scrollY, window.mouseMoves]');
      expect(listTop).toBeGreaterThan(0);
      expect(pageTop).toBe(0);
      expect(mouseMoves).toBe(0);

      await screen.swipe({ direction: 'down' });
      const scrolled = await screen.evaluate<number>('scrollY');
      expect(scrolled).toBeGreaterThan(0);
      await sleep(150);
      expect(await screen.evaluate('scrollY')).toBe(scrolled);
      expect(await screen.evaluate('window.mouseMoves')).toBe(0);
    });
    expect(events).toContain('touchmove');
  });

  it('refuses a touch swipe on a covered element or one with no room to pan, before any input', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/blocked-list');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 500 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    await session.app.open('/tiny');
    await expect(session.screen.getByRole('button', 'Tiny').swipe({ direction: 'down', timeout: 500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('too little room on screen to swipe down'),
    });
    expect(await session.screen.evaluate('window.events')).toEqual([]);

    await session.app.open('/');
    await expect(session.screen.swipe({ from: { x: 50, y: 50 }, to: { x: 51, y: 50 } })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('too short for the browser to read as a pan'),
    });
    expect(await session.screen.evaluate('window.events')).toEqual([]);
  });

  it('refuses a touch swipe that would start where something covers the element, though its centre is clear', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/footer-list');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('the swipe cannot start on it'),
    });
    expect(await session.screen.evaluate('window.events')).toEqual([]);
    expect(await session.screen.evaluate('document.querySelector(\'[role="list"]\').scrollTop')).toBe(0);
  });

  it('swipes an element in a frame within the frame, though the element extends past it', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/frame-list');
    await session.screen.frameLocator('iframe').getByRole('list', 'Inner').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('document.querySelector(\'iframe\').contentDocument.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
    expect(await session.screen.evaluate('[scrollY, window.events]')).toEqual([0, []]);
  });

  it('swipes a list taller than the frame it is in, within the part the frame shows', async () => {
    await using session = await touchHost.newSession();
    await session.app.open('/tall-frame-list');
    await session.screen.frameLocator('iframe').getByRole('list', 'Inner').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('document.querySelector(\'iframe\').contentDocument.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
    expect(await session.screen.evaluate('[scrollY, window.events]')).toEqual([0, []]);
  });

  it('drags a finger for dragTo() and a path swipe()', async () => {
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
  });

  it('taps a custom file-chooser button with touch events during setInputFiles()', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-touch-'));
    try {
      const file = path.join(dir, 'note.txt');
      writeFileSync(file, 'hello');
      const events = await runTouch('/upload', async ({ screen }) => {
        await screen.getByRole('button', 'Upload').setInputFiles(file);
        expect(await screen.evaluate('window.uploaded')).toBe('note.txt');
      });
      expect(events.slice(0, 3)).toEqual(['touchstart', 'touchend', 'click']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps click(), click({ position }), dblclick(), click({ count }), and hover() on the mouse', async () => {
    const click = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click();
    });
    expect(click).toEqual(['click']);

    const position = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click({ position: { x: 10, y: 10 } });
    });
    expect(position).toEqual(['click']);

    const dblclick = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').dblclick();
    });
    expect(dblclick).toEqual(['click', 'click', 'dblclick']);

    const count = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click({ count: 3 });
    });
    expect(count).toEqual(['click', 'click', 'dblclick', 'click']);

    await using session = await touchHost.newSession();
    await session.app.open('/');
    await session.screen.getByRole('button', 'Go').hover();
    expect(await session.screen.evaluate('window.mouseMoves')).toBeGreaterThan(0);
    expect(await session.screen.evaluate('window.events')).toEqual([]);
  });

  it('clicks without touch events when touchscreen is not enabled', async () => {
    await using session = await defaultHost.newSession();
    await session.app.open('/');
    expect(await session.screen.evaluate(TOUCH_PROBE)).toEqual([0, false, false]);
    await session.screen.getByRole('button', 'Go').tap();
    expect(await session.screen.evaluate('window.events')).toEqual(['click']);
  });

  it('fails every attempt on Firefox, which cannot emulate a touchscreen', async () => {
    const host = await launch(bidi({ browser: 'firefox', touchscreen: true }), { app: { url }, handleSignals: false });
    try {
      await expect(host.newSession()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: expect.stringContaining("use browser: 'chromium'"),
      });
    } finally {
      await host.close();
    }
  });
});
