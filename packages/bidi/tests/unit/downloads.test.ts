import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineCall, EngineEvent } from '@e2e-dev/core/engine';
import { collectDownloads, DownloadTracker, type DownloadSink } from '../../src/downloads.ts';
import { BidiConnection, type BidiEventParams, type BidiTransport } from '../../src/protocol/connection.ts';

const scratch: string[] = [];
const trackers: DownloadTracker[] = [];
afterEach(() => {
  // An ended handle's download directories go at the sweep run after the user context is gone.
  for (const tracker of trackers.splice(0)) {
    tracker.clear();
    tracker.sweep();
  }
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A tracker whose ended download directories are removed after the test. */
function newTracker(belongs: ConstructorParameters<typeof DownloadTracker>[0]): DownloadTracker {
  const tracker = new DownloadTracker(belongs);
  trackers.push(tracker);
  return tracker;
}

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bidi-downloads-test-'));
  scratch.push(dir);
  return dir;
}

/** A connection whose browser answers every command and records them. */
function fakeBrowser(): { connection: BidiConnection; sent: { method: string; params: unknown }[] } {
  let receive: (message: string) => void = () => undefined;
  const sent: { method: string; params: unknown }[] = [];
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: unknown };
      sent.push({ method, params });
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: {} })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { connection: new BidiConnection(transport), sent };
}

function call(timeoutMs: number): EngineCall {
  return { signal: new AbortController().signal, timeoutMs, origin: 'test' };
}

type DownloadEvent = Extract<EngineEvent, { readonly type: 'download' }>;

/** A sink recording emitted `download` events. */
function sinkFor(tracker: DownloadTracker): DownloadSink & { readonly emitted: DownloadEvent[] } {
  const emitted: DownloadEvent[] = [];
  return {
    tracker,
    emitted,
    emit: (event) => {
      emitted.push(event);
    },
  };
}

function begin(
  download: string,
  extra: Partial<BidiEventParams<'browsingContext.downloadWillBegin'>> = {},
): BidiEventParams<'browsingContext.downloadWillBegin'> {
  return {
    context: 'tab',
    navigation: null,
    timestamp: 0,
    url: 'http://app/file',
    download,
    suggestedFilename: 'report.txt',
    userContext: 'mine',
    ...extra,
  } as BidiEventParams<'browsingContext.downloadWillBegin'>;
}

function complete(
  download: string,
  filepath: string,
  extra: Partial<BidiEventParams<'browsingContext.downloadWillBegin'>> = {},
): BidiEventParams<'browsingContext.downloadEnd'> {
  return { ...begin(download, extra), status: 'complete', filepath } as BidiEventParams<'browsingContext.downloadEnd'>;
}

function canceled(download: string): BidiEventParams<'browsingContext.downloadEnd'> {
  return { ...begin(download), status: 'canceled' } as BidiEventParams<'browsingContext.downloadEnd'>;
}

describe('DownloadTracker', () => {
  it("points the user context's downloads at a directory of the handle's, and removes it only at sweep", async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    await tracker.allow(browser.connection, 'mine');
    const { params } = browser.sent.find((each) => each.method === 'browser.setDownloadBehavior')!;
    const folder = (params as { downloadBehavior: { destinationFolder: string } }).downloadBehavior.destinationFolder;
    expect(params).toMatchObject({ downloadBehavior: { type: 'allowed' }, userContexts: ['mine'] });
    expect(existsSync(folder)).toBe(true);
    tracker.clear();
    // The browser can save into it until the surface removed the user context.
    expect(existsSync(folder)).toBe(true);
    expect(tracker.sweep()).toEqual([]);
    expect(existsSync(folder)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps a download directory it cannot remove for the next sweep', async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    await tracker.allow(browser.connection, 'mine');
    const { params } = browser.sent.find((each) => each.method === 'browser.setDownloadBehavior')!;
    const folder = (params as { downloadBehavior: { destinationFolder: string } }).downloadBehavior.destinationFolder;
    scratch.push(folder);
    const locked = path.join(folder, 'locked');
    mkdirSync(locked);
    writeFileSync(path.join(locked, 'report.csv'), 'a,b\n');
    chmodSync(locked, 0o500);
    tracker.clear();
    try {
      expect(tracker.sweep()).toEqual([folder]);
      expect(existsSync(folder)).toBe(true);
    } finally {
      chmodSync(locked, 0o700);
    }
    expect(tracker.sweep()).toEqual([]);
    expect(existsSync(folder)).toBe(false);
  });

  it("saves the downloads a trigger starts in start order, emits independent Blobs, and ignores another user context's", async () => {
    const tracker = newTracker((origin) => origin.userContext === 'mine');
    const saved = tempDir();
    writeFileSync(path.join(saved, 'a'), 'first');
    writeFileSync(path.join(saved, 'b'), 'second');
    const sink = sinkFor(tracker);
    const files = await collectDownloads(
      sink,
      async () => {
        tracker.downloadWillBegin(begin('other', { userContext: 'theirs' }));
        tracker.downloadWillBegin(begin('1', { suggestedFilename: '../a b.txt' }));
        tracker.downloadWillBegin(begin('2', { suggestedFilename: 'report.csv' }));
        tracker.downloadEnd(complete('2', path.join(saved, 'b')));
        tracker.downloadEnd(complete('1', path.join(saved, 'a')));
      },
      2,
      call(5_000),
      'context.waitForDownloads',
    );
    expect(files.map((file) => file.suggestedFilename)).toEqual(['../a b.txt', 'report.csv']);
    expect(files.every((file) => file.path === file.absolutePath && path.isAbsolute(file.absolutePath))).toBe(true);
    expect(files.map((file) => readFileSync(file.absolutePath, 'utf8'))).toEqual(['first', 'second']);
    // Removing the returned files leaves the emitted report Blobs intact.
    for (const file of files) rmSync(file.absolutePath);
    expect(sink.emitted.map((event) => [event.suggestedFilename, event.data.type])).toEqual([
      ['../a b.txt', 'text/plain'],
      ['report.csv', 'text/csv'],
    ]);
    expect(await Promise.all(sink.emitted.map((event) => event.data.text()))).toEqual(['first', 'second']);
  });

  it('takes the downloads of every tab of the handle, a background tab and frame included', async () => {
    const tracker = newTracker((origin) => origin.userContext === 'mine');
    const saved = tempDir();
    writeFileSync(path.join(saved, 'background'), 'background tab');
    writeFileSync(path.join(saved, 'shown'), 'shown tab');
    const files = await collectDownloads(
      sinkFor(tracker),
      async () => {
        tracker.downloadWillBegin(begin('other', { context: 'their-tab', userContext: 'theirs' }));
        tracker.downloadWillBegin(begin('1', { context: 'background-tab', suggestedFilename: 'background.txt' }));
        tracker.downloadEnd(complete('1', path.join(saved, 'background'), { context: 'background-tab' }));
        tracker.downloadWillBegin(begin('2', { context: 'frame', suggestedFilename: 'shown.txt' }));
        tracker.downloadEnd(complete('2', path.join(saved, 'shown'), { context: 'frame' }));
      },
      2,
      call(1_000),
      'context.waitForDownloads',
    );
    expect(files.map((file) => [file.suggestedFilename, readFileSync(file.absolutePath, 'utf8')])).toEqual([
      ['background.txt', 'background tab'],
      ['shown.txt', 'shown tab'],
    ]);
  });

  it('fails with the browser canceling the download', async () => {
    const tracker = newTracker(() => true);
    const run = collectDownloads(
      sinkFor(tracker),
      async () => {
        tracker.downloadWillBegin(begin('1'));
        tracker.downloadEnd(canceled('1'));
      },
      1,
      call(5_000),
      'context.waitForDownload',
    );
    await expect(run).rejects.toThrow(/canceled "report.txt"/);
  });

  it('says no download started when the trigger started none', async () => {
    const tracker = newTracker(() => true);
    const run = collectDownloads(sinkFor(tracker), async () => undefined, 1, call(150), 'context.waitForDownload');
    await expect(run).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/^no download started within \d+ms; the trigger resolved after \d+ms$/) });
  });

  it('keeps the error of a trigger that failed', async () => {
    const tracker = newTracker(() => true);
    const run = collectDownloads(sinkFor(tracker), () => Promise.reject(new Error('the trigger broke')), 1, call(1_000), 'context.waitForDownload');
    await expect(run).rejects.toThrow('the trigger broke');
  });

  it('leaves downloads unsupported on a browser that refused the events', () => {
    const tracker = newTracker(() => true);
    tracker.refuseEvents(new Error('unknown event'));
    expect(() => tracker.watch(() => undefined)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
  });

  it("keeps one attempt's refused download behavior from the next attempt, and a refusal of the events for the browser", async () => {
    let refuse = true;
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const { id } = JSON.parse(message) as { id: number };
        const answer = refuse ? { type: 'error', id, error: 'unsupported operation', message: 'no downloads here' } : { type: 'success', id, result: {} };
        queueMicrotask(() => receive(JSON.stringify(answer)));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    const tracker = newTracker(() => true);
    await tracker.allow(connection, 'uc1');
    expect(() => tracker.watch(() => undefined)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    tracker.clear();

    refuse = false;
    await tracker.allow(connection, 'uc2');
    tracker.watch(() => undefined)();
    tracker.refuseEvents(new Error('unknown event'));
    tracker.clear();
    await tracker.allow(connection, 'uc3');
    expect(() => tracker.watch(() => undefined)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    tracker.clear();
  });

  it('ignores a superseded allow() rejection after a replacement context configured downloads or clear() ran', async () => {
    let receive: (message: string) => void = () => undefined;
    const pending = new Map<string, number>();
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { userContexts: string[] } };
        pending.set(params.userContexts[0]!, id);
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const connection = new BidiConnection(transport);
    const tracker = newTracker(() => true);

    const first = tracker.allow(connection, 'uc1');
    const second = tracker.allow(connection, 'uc2');
    // The replacement context succeeds first.
    receive(JSON.stringify({ type: 'success', id: pending.get('uc2'), result: {} }));
    await second;
    // The superseded context rejects afterward: must not break watch() on uc2.
    receive(JSON.stringify({ type: 'error', id: pending.get('uc1'), error: 'no such user context', message: 'gone' }));
    await first;
    tracker.watch(() => undefined)();

    // A rejection arriving after clear() must not poison the tracker either.
    const third = tracker.allow(connection, 'uc3');
    tracker.clear();
    receive(JSON.stringify({ type: 'error', id: pending.get('uc3'), error: 'no such user context', message: 'gone' }));
    await third;
    tracker.watch(() => undefined)();
  });

  it('tells a navigation that turned into a download from one that failed', async () => {
    const tracker = newTracker(() => true);
    const since = Date.now();
    const aborted = new Error('browsingContext.navigate: unknown error: net::ERR_ABORTED');
    expect(await tracker.turnedIntoDownload('tab', since, new Error('net::ERR_CONNECTION_REFUSED'), { waitMs: 50 })).toBe(false);
    expect(await tracker.turnedIntoDownload('tab', since, aborted, { waitMs: 50 })).toBe(false);
    setTimeout(() => tracker.downloadWillBegin(begin('1')), 20);
    expect(await tracker.turnedIntoDownload('tab', since, aborted, { waitMs: 1_000 })).toBe(true);
    expect(await tracker.turnedIntoDownload('other-tab', since, undefined, { waitMs: 0 })).toBe(false);
  });

  it("counts only a download the browser names the navigation for, or none, as that navigation's", async () => {
    const tracker = newTracker(() => true);
    const since = Date.now();
    tracker.downloadWillBegin(begin('1', { navigation: 'earlier' }));
    expect(await tracker.turnedIntoDownload('tab', since, undefined, { waitMs: 0, navigation: 'nav' })).toBe(false);
    tracker.downloadWillBegin(begin('2', { navigation: 'nav' }));
    expect(await tracker.turnedIntoDownload('tab', since, undefined, { waitMs: 0, navigation: 'nav' })).toBe(true);
  });

  it("counts only a download of one of the navigation's own URLs when they are given", async () => {
    const tracker = newTracker(() => true);
    const since = Date.now();
    const failed = new Error('net::ERR_EMPTY_RESPONSE');
    tracker.downloadWillBegin(begin('1', { url: 'http://app/export.csv' }));
    expect(await tracker.turnedIntoDownload('tab', since, failed, { urls: new Set(['http://app/hang-up']) })).toBe(false);
    expect(await tracker.turnedIntoDownload('tab', since, failed, { urls: new Set(['http://app/go', 'http://app/export.csv']) })).toBe(true);
  });
});
