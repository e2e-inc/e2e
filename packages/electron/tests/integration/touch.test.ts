/**
 * `electron({ touchscreen: true })` on a real app: what the page reads of
 * the device, and which input each action reaches it as.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineCall, EngineScreen, EngineSessionHandle, LocatorExpression, NodeRef, Screen } from '@e2e-dev/core/engine';
import { electron } from '../../src/engine.ts';
import type { ElectronExtension } from '../../src/fixtures.ts';
import type { ElectronScreenMembers } from '../../src/screen-members.ts';
import { testSteps } from '../unit/helpers/steps.ts';
import { electronBinary } from './electron-binary.ts';

const PAGE = `<title>Touch</title>
<style>body { margin: 0 } #list { height: 150px; overflow: auto } #card, #zone { display: inline-block; width: 120px; height: 60px }</style>
<button id="tap">Tap</button>
<label id="agree"><input type="checkbox" id="box"> Agree</label>
<div id="list" role="list" aria-label="Items"><div style="height: 2000px">Rows</div></div>
<div id="card" role="button" aria-label="Card">Card</div><div id="zone" role="region" aria-label="Zone">Zone</div>
<script>
  globalThis.log = [];
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown', 'click', 'contextmenu']) {
    document.addEventListener(type, (event) => log.push(type + ':' + (event.pointerType ?? '') + ':' + (event.target.closest?.('[id]')?.id ?? '')), { capture: true, passive: true });
  }
</script>`;

// A list whose centre is clear, and a bar over its lower part, where a swipe down puts the finger first.
const COVERED_PAGE = `<title>Covered</title>
<style>body { margin: 0 } #wrap { position: relative } #feed { height: 150px; overflow: auto } #bar { position: absolute; bottom: 0; width: 100%; height: 50px }</style>
<div id="wrap"><div id="feed" role="list" aria-label="Feed"><div style="height: 2000px">Rows</div></div><div id="bar">Bar</div></div>
<script>
  globalThis.log = [];
  document.addEventListener('touchstart', () => log.push('touchstart'), { capture: true, passive: true });
</script>`;

// A list wholly in the window whose lower part a fixed footer covers, in a page tall enough to scroll the list to the centre.
const FOOTER_PAGE = `<title>Footer</title>
<style>body { margin: 0 } #feed { margin-top: 230px; height: 150px; overflow: auto } #footer { position: fixed; bottom: 0; width: 100%; height: 100px }</style>
<div id="feed" role="list" aria-label="Feed"><div style="height: 2000px">Rows</div></div><div style="height: 1000px"></div><div id="footer">Footer</div>`;

function mainOf(page: string): string {
  return `const { app, BrowserWindow } = require('electron');
app.on('window-all-closed', () => undefined);
app.whenReady().then(() => new BrowserWindow({ show: false, width: 500, height: 400, useContentSize: true, autoHideMenuBar: true }).loadURL('data:text/html,' + encodeURIComponent(${JSON.stringify(page)})));
`;
}

const MAIN = mainOf(PAGE);

// The page is on 127.0.0.1 and its frame on localhost: another site, which Chromium puts in another renderer.
const FRAMED_MAIN = `const { app, BrowserWindow } = require('electron');
const http = require('node:http');
app.on('window-all-closed', () => undefined);
const serve = (html) => http.createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end(html); });
const inner = serve('<script>parent.postMessage(navigator.maxTouchPoints, "*")</script>');
inner.listen(0, '127.0.0.1', () => {
  const outer = serve('<title>Framed</title><script>addEventListener("message", (event) => { globalThis.framePoints = event.data })</script><iframe src="http://localhost:' + inner.address().port + '/"></iframe>');
  outer.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + outer.address().port + '/')));
});
`;

const signal = new AbortController().signal;
const disposables: (() => Promise<void>)[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function callOf(screen?: string, timeoutMs = 10_000): EngineCall {
  return { signal, timeoutMs, origin: 'test', ...(screen === undefined ? {} : { screenId: screen }) };
}

function role(value: string, name?: string): LocatorExpression {
  return {
    kind: 'query',
    query: { kind: 'role', value: { kind: 'string', value, exact: true }, ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }) },
  };
}

interface Running {
  readonly handle: EngineSessionHandle<ElectronExtension>;
  /** The open windows once there are `count` of them. */
  screens(count: number): Promise<readonly EngineScreen[]>;
  /** What the engine adds to the screen `screen` names. */
  members(screen: string): ElectronScreenMembers;
  find(value: string, name?: string): Promise<NodeRef>;
  /** What the first window's page heard, without the moves. */
  heard(): Promise<string[]>;
}

async function launch(touchscreen: boolean, main = MAIN): Promise<Running> {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-touch-'));
  directories.push(directory);
  writeFileSync(path.join(directory, 'main.js'), main);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'touch-test', main: 'main.js' }));
  const worker = await electron({ executablePath: electronBinary(), touchscreen }).start({ app: { declared: { appPath: '.' } }, projectRoot: directory, headed: false, signal, onEvent: () => undefined });
  disposables.push(() => worker.dispose({ signal }));
  const handle = await worker.open({ signal });
  await handle.restart!(callOf(undefined, 20_000));
  const screens = async (count: number): Promise<readonly EngineScreen[]> => {
    await expect.poll(async () => (await handle.screens!.list(callOf())).length, { timeout: 10_000 }).toBe(count);
    return await handle.screens!.list(callOf());
  };
  const members = (screen: string): ElectronScreenMembers =>
    handle.extend!(testSteps(10_000), {} as Screen).screen!({} as Screen, {} as EngineScreen, testSteps(10_000, { screenId: screen })) as ElectronScreenMembers;
  const [first] = await screens(1);
  const find = async (value: string, name?: string): Promise<NodeRef> => {
    const [node] = await handle.locate!(role(value, name), callOf());
    if (node === undefined) throw new Error(`no ${value} in the window`);
    return node.ref;
  };
  const heard = async (): Promise<string[]> => (await members(first!.id).evaluate(() => (globalThis as unknown as { log: string[] }).log)).filter((entry) => !entry.startsWith('touchmove'));
  return { handle, screens, members, find, heard };
}

describe('electron({ touchscreen: true })', () => {
  it('makes every window read as a touchscreen, one the app opens later too', async () => {
    const { handle, screens, members } = await launch(true);
    const [first] = await screens(1);
    const device = (): { points: number; events: boolean } => ({ points: navigator.maxTouchPoints, events: 'ontouchstart' in window });
    expect(await members(first!.id).evaluate(device)).toEqual({ points: 1, events: true });
    const context = handle.extend!(testSteps(10_000), {} as Screen).context!;
    await context.evaluate(({ BrowserWindow }) => void new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Later</title>'));
    const [, later] = await screens(2);
    expect(await members(later!.id).evaluate(device)).toEqual({ points: 1, events: true });
  });

  it('makes a frame of another site read as a touchscreen before its first script runs', async () => {
    const { screens, members } = await launch(true, FRAMED_MAIN);
    const [first] = await screens(1);
    await expect.poll(() => members(first!.id).evaluate(() => (globalThis as unknown as { framePoints?: number }).framePoints), { timeout: 10_000 }).toBe(1);
  });

  it('taps with a finger, and clicks with the mouse when the test asks for a click', async () => {
    const { handle, find, heard } = await launch(true);
    const button = await find('button', 'Tap');
    await handle.perform!(button, { kind: 'tap' }, callOf());
    await expect.poll(heard).toEqual(['pointerdown:touch:tap', 'touchstart::tap', 'touchend::tap', 'click:touch:tap']);
    await handle.perform!(button, { kind: 'tap', pointer: 'mouse' }, callOf());
    await expect.poll(async () => (await heard()).slice(4)).toEqual(['pointerdown:mouse:tap', 'click:mouse:tap']);
  });

  it('checks a box with a finger', async () => {
    const { handle, find, heard } = await launch(true);
    await handle.perform!(await find('checkbox'), { kind: 'check' }, callOf());
    expect(await heard()).toContain('pointerdown:touch:box');
    await expect(handle.perform!(await find('checkbox'), { kind: 'check' }, callOf())).resolves.toBeUndefined();
  });

  it('swipes a list with a finger, and the list stops where the finger lifted', async () => {
    const { handle, screens, members, find, heard } = await launch(true);
    const [first] = await screens(1);
    const scrolled = (): Promise<number> => members(first!.id).evaluate(() => document.querySelector('#list')!.scrollTop);
    await handle.perform!(await find('list', 'Items'), { kind: 'swipe', direction: 'down' }, callOf());
    const after = await scrolled();
    expect(after).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await scrolled()).toBe(after);
    expect(await heard()).toEqual(['pointerdown:touch:list', 'touchstart::list', 'touchend::list']);
  });

  it('refuses a swipe that would start where another element covers the list, before the finger goes down', async () => {
    const { handle, find, heard } = await launch(true, mainOf(COVERED_PAGE));
    await expect(handle.perform!(await find('list', 'Feed'), { kind: 'swipe', direction: 'down' }, callOf(undefined, 2_000))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await heard()).toEqual([]);
  });

  it('scrolls a list whose lower part a fixed footer covers to the window centre, then swipes it', async () => {
    const { handle, screens, members, find } = await launch(true, mainOf(FOOTER_PAGE));
    const [first] = await screens(1);
    await handle.perform!(await find('list', 'Feed'), { kind: 'swipe', direction: 'down' }, callOf());
    expect(await members(first!.id).evaluate(() => document.querySelector('#feed')!.scrollTop)).toBeGreaterThan(0);
  });

  it('holds a long press and drags with a finger', async () => {
    const { handle, find, heard } = await launch(true);
    const card = await find('button', 'Card');
    await handle.perform!(card, { kind: 'longPress', durationMs: 300 }, callOf());
    await handle.perform!(card, { kind: 'dragTo', target: await find('region', 'Zone') }, callOf());
    const touches = (await heard()).filter((entry) => entry.startsWith('touch'));
    expect(touches).toEqual(['touchstart::card', 'touchend::card', 'touchstart::card', 'touchend::card']);
  });

  it('keeps secondary taps on the mouse', async () => {
    const { handle, find, heard } = await launch(true);
    await handle.perform!(await find('button', 'Tap'), { kind: 'secondaryTap' }, callOf());
    await expect.poll(heard).toEqual(['pointerdown:mouse:tap', 'contextmenu:mouse:tap']);
  });

  it('leaves a target with no touchscreen on the mouse', async () => {
    const { handle, screens, members, find, heard } = await launch(false);
    const [first] = await screens(1);
    expect(await members(first!.id).evaluate(() => navigator.maxTouchPoints)).toBe(0);
    await handle.perform!(await find('button', 'Tap'), { kind: 'tap' }, callOf());
    await expect.poll(heard).toEqual(['pointerdown:mouse:tap', 'click:mouse:tap']);
  });
});
