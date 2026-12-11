import { describe, expect, it, vi } from 'vitest';
import { screenshotPng, withPixels } from '../../src/capture.ts';
import type { MaskState } from '@e2e-dev/dom';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { Tab } from '../../src/tab.ts';

/** A 1x1 PNG's signature and header: all `readPngSize` reads. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** What one browsing context answers to the mask calls; undefined throws in the page, as a document that is gone does. */
interface Scripted {
  readonly place: MaskState | undefined;
  readonly remove: MaskState | undefined;
}

const CLEAN: MaskState = { count: 0, boxes: '', placed: true };

/** A tab whose browser answers the mask calls of each context as `scripted` says, with `frames` as the tree before and after (`null`: the tree cannot be read). */
function fakeTab(scripted: Record<string, Scripted>, frames: { before: string[]; after: string[] | null }): Tab {
  let receive: (message: string) => void = () => undefined;
  let trees = 0;
  const answer = (id: number, result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
  const transport: BidiTransport = {
    send: (message) => {
      const command = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; arguments?: { value: string }[] } };
      if (command.method === 'browsingContext.getTree') {
        const tree = trees === 0 ? frames.before : frames.after;
        trees += 1;
        if (tree === null) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'error', id: command.id, error: 'unknown error', message: 'the tree is gone' })));
          return;
        }
        const children = tree.map((context) => ({ context, children: [] }));
        answer(command.id, { contexts: [{ context: 'top', children }] });
        return;
      }
      if (command.method === 'browsingContext.captureScreenshot') {
        answer(command.id, { data: PNG.toString('base64') });
        return;
      }
      const name = command.params.arguments?.[0]?.value;
      const context = command.params.target?.context ?? '';
      const state = name === 'metrics' ? { width: 1, height: 1, scrollX: 0, scrollY: 0, pageWidth: 1, pageHeight: 1, devicePixelRatio: 1 } : name === 'placeMasks' ? scripted[context]?.place : scripted[context]?.remove;
      if (state === undefined) answer(command.id, { type: 'exception', realm: 'r', exceptionDetails: { text: 'the document is gone' } });
      else answer(command.id, { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(state) } });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Tab(new BidiConnection(transport), 'top');
}

describe('masked capture', () => {
  const shoot = (tab: Tab): Promise<Uint8Array> => screenshotPng(tab);

  it('keeps a capture whose masks held in every document', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: CLEAN, remove: CLEAN } }, { before: ['frame'], after: ['frame'] });
    await expect(shoot(tab)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('withholds a capture of a password-free document that another one replaced under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: { count: 0, boxes: '', placed: false } } }, { before: [], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('withholds a capture when a password-free frame still on the page cannot be read after it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: CLEAN, remove: undefined } }, { before: ['frame'], after: ['frame'] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  const PASSWORD: MaskState = { count: 1, boxes: '10,10,100,20', placed: true };

  it('withholds a capture whose mask did not cover its password field', async () => {
    const tab = fakeTab({ top: { place: { ...PASSWORD, placed: false }, remove: PASSWORD } }, { before: [], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /did not cover/ });
  });

  it("withholds a capture when the tab's frames cannot be read after it", async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN } }, { before: [], after: null });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /frames could not be read/ });
  });

  it('withholds a capture while a frame that took no masks is still on the page', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: undefined, remove: CLEAN } }, { before: ['frame'], after: ['frame'] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /could not be masked/ });
  });

  it('withholds a capture when a frame with a password field appeared under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, late: { place: CLEAN, remove: PASSWORD } }, { before: [], after: ['late'] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /frame appeared/ });
  });

  it('keeps a capture when a frame with no password field appeared under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, late: { place: CLEAN, remove: CLEAN } }, { before: [], after: ['late'] });
    await expect(shoot(tab)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('withholds a capture when a document with a masked password field cannot be read after it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: PASSWORD, remove: undefined } }, { before: ['frame'], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /masked password field could not be read/ });
  });

  it('withholds a capture when a password field appeared after its masks were placed', async () => {
    const tab = fakeTab({ top: { place: PASSWORD, remove: { ...PASSWORD, count: 2 } } }, { before: [], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /password field appeared/ });
  });

  it('withholds a capture when a password field moved out from under its mask', async () => {
    const tab = fakeTab({ top: { place: PASSWORD, remove: { ...PASSWORD, boxes: '10,300,100,20' } } }, { before: [], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /password field moved/ });
  });

  it('keeps a capture whose password field stayed under its mask', async () => {
    const tab = fakeTab({ top: { place: PASSWORD, remove: PASSWORD } }, { before: [], after: [] });
    await expect(shoot(tab)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('keeps a capture when a password-free frame went away under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: CLEAN, remove: undefined } }, { before: ['frame'], after: [] });
    await expect(shoot(tab)).resolves.toEqual(new Uint8Array(PNG));
  });
});

describe('a capture a navigation spoiled', () => {
  /**
   * How a navigation spoils a capture: it starts during the screenshot
   * (`event`); it overtakes the metrics call (`throws`); it started before
   * the capture and replaced the document under it with no event to show
   * (`realm`: the masks are taken away in another realm than the one they
   * were placed in); or it discarded the document as the masks were placed
   * (`discarded`, Firefox's answer for a document a navigation tore down);
   * or it starts during the screenshot, which the browser then never
   * answers (`unanswered`, as Chromium can leave it).
   */
  type Spoiler = 'event' | 'throws' | 'realm' | 'discarded' | 'unanswered';

  /** A tab whose first `spoiled` captures a navigation spoils as `how` says; later captures hold. */
  function navigatingTab(spoiled: number, how: Spoiler = 'event'): { tab: Tab; shots: () => number } {
    const throws = how === 'throws';
    let receive: (message: string) => void = () => undefined;
    let shots = 0;
    let places = 0;
    const send = (payload: unknown): void => queueMicrotask(() => receive(JSON.stringify(payload)));
    const transport: BidiTransport = {
      send: (message) => {
        const command = JSON.parse(message) as { id: number; method: string; params: { arguments?: { value: string }[] } };
        const answer = (result: unknown): void => send({ type: 'success', id: command.id, result });
        if (command.method === 'browsingContext.getTree') return answer({ contexts: [{ context: 'top', children: [] }] });
        if (command.method === 'browsingContext.captureScreenshot') {
          shots += 1;
          if (shots <= spoiled && (how === 'event' || how === 'unanswered')) send({ type: 'event', method: 'browsingContext.navigationStarted', params: { context: 'top', navigation: `n${shots}`, timestamp: 0, url: 'http://localhost/next' } });
          if (shots <= spoiled && how === 'unanswered') return;
          return answer({ data: PNG.toString('base64') });
        }
        if (command.params.arguments === undefined) {
          return answer({ type: 'success', realm: 'r', result: { type: 'undefined' } });
        }
        const name = command.params.arguments[0]?.value;
        if (name === 'metrics') {
          if (throws && shots < spoiled) {
            shots += 1;
            send({ type: 'event', method: 'browsingContext.navigationStarted', params: { context: 'top', navigation: `n${shots}`, timestamp: 0, url: 'http://localhost/next' } });
            return send({ type: 'error', id: command.id, error: 'unknown error', message: 'Execution context was destroyed.' });
          }
          return answer({ type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify({ width: 1, height: 1, scrollX: 0, scrollY: 0, pageWidth: 1, pageHeight: 1, devicePixelRatio: 1 }) } });
        }
        if (name === 'placeMasks') {
          places += 1;
          if (how === 'discarded' && places <= spoiled) {
            return send({ type: 'error', id: command.id, error: 'no such frame', message: "DiscardedBrowsingContextError: Actor 'MessageHandlerFrame' destroyed before query 'MessageHandlerFrameParent:sendCommand' was resolved" });
          }
        }
        const lost = name === 'removeMasks' && shots <= spoiled && (how === 'event' || how === 'realm');
        // The document that replaced the masked one answers in a realm of its own.
        const realm = how === 'realm' && lost ? `r${shots}` : 'r';
        answer({ type: 'success', realm, result: { type: 'string', value: JSON.stringify(lost ? { ...CLEAN, placed: false } : CLEAN) } });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    return { tab: new Tab(new BidiConnection(transport), 'top'), shots: () => shots };
  }

  const shoot = (tab: Tab, until?: number): Promise<Uint8Array> => screenshotPng(tab, undefined, until);

  it('takes the capture again of the document that replaced the one it masked', async () => {
    const { tab, shots } = navigatingTab(2);
    await expect(shoot(tab, Date.now() + 2_000)).resolves.toEqual(new Uint8Array(PNG));
    expect(shots()).toBe(3);
  });

  it('takes the capture again when a navigation overtook one of its calls', async () => {
    const { tab } = navigatingTab(2, 'throws');
    await expect(shoot(tab, Date.now() + 2_000)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('takes the capture again when the masks were taken away in another document, with no navigation event under it', async () => {
    const { tab, shots } = navigatingTab(2, 'realm');
    await expect(shoot(tab, Date.now() + 2_000)).resolves.toEqual(new Uint8Array(PNG));
    expect(shots()).toBe(3);
  });

  it('takes the capture again when a navigation discarded the document its masks were placed in', async () => {
    const { tab } = navigatingTab(2, 'discarded');
    await expect(shoot(tab, Date.now() + 2_000)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('takes the capture again when the browser never answers a screenshot a navigation overtook', async () => {
    const { tab, shots } = navigatingTab(1, 'unanswered');
    await expect(shoot(tab, Date.now() + 5_000)).resolves.toEqual(new Uint8Array(PNG));
    expect(shots()).toBe(2);
  });

  it('withholds a capture whose masks were lost in the same document, with no navigation under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: { ...CLEAN, placed: false } } }, { before: [], after: [] });
    await expect(screenshotPng(tab, undefined, Date.now() + 2_000)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /did not last/ });
  });

  it('times out when the page replaced its document during every capture', async () => {
    const { tab } = navigatingTab(Number.POSITIVE_INFINITY);
    await expect(shoot(tab, Date.now() + 300)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('takes no capture again of a tab that closed under it', async () => {
    let receive: (message: string) => void = () => undefined;
    let tab: Tab | undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const command = JSON.parse(message) as { id: number; method: string };
        const payload =
          command.method === 'browsingContext.getTree'
            ? { type: 'success', id: command.id, result: { contexts: [{ context: 'top', children: [] }] } }
            : { type: 'error', id: command.id, error: 'no such frame', message: 'Browsing context with id top not found' };
        if (payload.type === 'error') tab!.closed = true;
        queueMicrotask(() => receive(JSON.stringify(payload)));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    tab = new Tab(new BidiConnection(transport), 'top');
    const started = Date.now();
    await expect(shoot(tab, Date.now() + 2_000)).rejects.toMatchObject({ error: 'no such frame' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('starts no capture again once the pause before it spent the time left', async () => {
    const { tab } = navigatingTab(1, 'throws');
    await expect(shoot(tab, Date.now() + 15)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('withholds a spoiled capture without a deadline to take it again by', async () => {
    const { tab } = navigatingTab(1);
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('starts the navigation watcher only when a queued capture takes its turn', async () => {
    vi.useFakeTimers();
    try {
      let receive: (message: string) => void = () => undefined;
      let shots = 0;
      let releaseFirstShot: (() => void) | undefined;
      const send = (payload: unknown): void => queueMicrotask(() => receive(JSON.stringify(payload)));
      const transport: BidiTransport = {
        send: (message) => {
          const command = JSON.parse(message) as { id: number; method: string; params: { arguments?: { value: string }[] } };
          const answer = (result: unknown): void => send({ type: 'success', id: command.id, result });
          if (command.method === 'browsingContext.getTree') return answer({ contexts: [{ context: 'top', children: [] }] });
          if (command.method === 'browsingContext.captureScreenshot') {
            shots += 1;
            if (shots === 1) {
              releaseFirstShot = () => answer({ data: PNG.toString('base64') });
              return;
            }
            setTimeout(() => answer({ data: PNG.toString('base64') }), 1_400);
            return;
          }
          if (command.params.arguments === undefined) return answer({ type: 'success', realm: 'r', result: { type: 'undefined' } });
          const name = command.params.arguments[0]?.value;
          if (name === 'metrics') {
            return answer({ type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify({ width: 1, height: 1, scrollX: 0, scrollY: 0, pageWidth: 1, pageHeight: 1, devicePixelRatio: 1 }) } });
          }
          answer({ type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(CLEAN) } });
        },
        onMessage: (handler) => {
          receive = handler;
        },
        onClose: () => undefined,
        close: () => undefined,
      };
      const tab = new Tab(new BidiConnection(transport), 'top');
      const first = shoot(tab, Date.now() + 5_000);
      await vi.waitFor(() => expect(releaseFirstShot).toBeDefined());
      // Queue capture B while capture A is still in flight, then emit a navigation during A.
      const second = shoot(tab, Date.now() + 5_000);
      send({ type: 'event', method: 'browsingContext.navigationStarted', params: { context: 'top', navigation: 'n1', timestamp: 0, url: 'http://localhost/next' } });
      releaseFirstShot!();
      await first;
      // Capture B's screenshot takes 1.4s with no navigation under B; it must not be abandoned at 1s.
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(second).resolves.toEqual(new Uint8Array(PNG));
      expect(shots).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns the snapshot tree without pixels when a navigation overtakes withPixels without a deadline', async () => {
    const base = { root: { ref: { id: 'root', revision: 'r1' } }, viewport: { width: 800, height: 600 } };
    const { tab: throwing } = navigatingTab(1, 'throws');
    const fromThrow = await withPixels(throwing, base, false);
    expect(fromThrow).toEqual({ ...base, maskedRegionCount: 0 });

    const { tab: unanswered } = navigatingTab(1, 'unanswered');
    const fromUnanswered = await withPixels(unanswered, base, false);
    expect(fromUnanswered).toEqual({ ...base, maskedRegionCount: 0 });
  });
});
