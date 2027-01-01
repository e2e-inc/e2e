import type { Session } from '@e2e-dev/dom/cdp';
import { describe, expect, it } from 'vitest';
import { CdpPageLogTracker, installCdpAppLog } from '../../src/chromium/app-log.ts';

function recorder() {
  const delivered: string[] = [];
  const deliver = (text: string) => (screen: { readonly id: string } | undefined) => {
    delivered.push(`${text}@${screen?.id ?? 'app'}`);
  };
  return { delivered, deliver };
}

describe('CdpPageLogTracker', () => {
  it('keeps a held page\'s console errors when debug chatter fills its own group', () => {
    const tracker = new CdpPageLogTracker();
    const { delivered, deliver } = recorder();
    tracker.hold('popup');

    tracker.withScreen('popup', 'errorOrWarning', 10, deliver('broken'));
    for (let index = 0; index < 600; index += 1) tracker.withScreen('popup', 'infoOrDebug', 10, deliver(`tick ${index}`));
    tracker.withScreen('popup', 'pageError', 10, deliver('boom'));
    tracker.assign('popup', { id: 'tab-2', first: false });

    expect(delivered).toContain('broken@tab-2');
    expect(delivered).toContain('boom@tab-2');
    expect(delivered).not.toContain('tick 0@tab-2');
    expect(delivered).toContain('tick 599@tab-2');
    expect(delivered).toHaveLength(502);
  });

  it('keeps a held page\'s newest console lines within a bounded size when each is very long', () => {
    const tracker = new CdpPageLogTracker();
    const { delivered, deliver } = recorder();
    tracker.hold('popup');

    tracker.withScreen('popup', 'errorOrWarning', 10, deliver('broken'));
    for (let index = 0; index < 20; index += 1) tracker.withScreen('popup', 'infoOrDebug', 100_000, deliver(`long ${index}`));
    tracker.withScreen('popup', 'infoOrDebug', 5_000_000, deliver('huge'));
    tracker.assign('popup', { id: 'tab-2', first: false });

    expect(delivered).toEqual(['broken@tab-2', 'huge@tab-2']);
  });

  it('hands on what a page logged before it closed, with no screen, when it never joined the tabs', () => {
    const tracker = new CdpPageLogTracker();
    const { delivered, deliver } = recorder();
    tracker.hold('popup');

    tracker.withScreen('popup', 'infoOrDebug', 10, deliver('bye'));
    tracker.release('popup');

    expect(delivered).toEqual(['bye@app']);
  });

  it.each(['markForeign', 'markEarlier'] as const)('drops what a page logged before and after %s left it out', (leaveOut) => {
    const tracker = new CdpPageLogTracker();
    const { delivered, deliver } = recorder();
    tracker.hold('found');

    tracker.withScreen('found', 'errorOrWarning', 10, deliver('secret from another tab'));
    tracker[leaveOut]('found');
    tracker.withScreen('found', 'pageError', 10, deliver('thrown in another tab'));
    tracker.release('found');

    expect(delivered).toEqual([]);
  });

  it('delivers only what an earlier page logs once the attempt claims it', () => {
    const tracker = new CdpPageLogTracker();
    const { delivered, deliver } = recorder();
    tracker.markEarlier('found');
    tracker.withScreen('found', 'infoOrDebug', 10, deliver('before'));
    tracker.claimEarlier('found');
    tracker.withScreen('found', 'infoOrDebug', 10, deliver('after'));
    tracker.assign('found', { id: 'tab-1', first: true });

    expect(delivered).toEqual(['after@tab-1']);
  });

  it('releases the RemoteObject handle on Runtime.exceptionThrown', () => {
    const tracker = new CdpPageLogTracker();
    const listeners = new Map<string, ((params: object) => void)[]>();
    const released: string[] = [];
    const session = {
      on: (event: string, handler: (params: object) => void) => {
        listeners.set(event, [...listeners.get(event) ?? [], handler]);
        return () => undefined;
      },
      onDetach: () => () => undefined,
      send: async (method: string, params: { objectId?: string }) => {
        if (method === 'Runtime.releaseObject' && params.objectId !== undefined) released.push(params.objectId);
        return {};
      },
    } as unknown as Session;

    installCdpAppLog(session, 'tab-1', () => undefined, tracker, {
      browser: 'chromium',
      ownNavigation: () => false,
      testPage: () => 'tab-1',
    });

    for (const handler of listeners.get('Runtime.exceptionThrown') ?? []) {
      handler({
        timestamp: Date.now(),
        exceptionDetails: {
          exceptionId: 1,
          text: 'Uncaught',
          lineNumber: 0,
          columnNumber: 0,
          exception: { type: 'object', subtype: 'error', objectId: 'err-obj-1', description: 'Error: boom' },
        },
      });
    }

    expect(released).toEqual(['err-obj-1']);
  });
});
