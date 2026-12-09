import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OperationContext } from '@e2e-dev/core/engine';
import { collectDownloads, downloadName, DownloadTracker, type DownloadSink } from '../../src/downloads.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

const scratch: string[] = [];
const trackers: DownloadTracker[] = [];
afterEach(() => {
  // An ended attempt's download directory goes at the sweep the surface runs after the user context is gone.
  for (const tracker of trackers.splice(0)) tracker.sweep();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A tracker whose ended attempts' download directories are removed after the test. */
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

/** A connection whose browser answers every command, records them, and sends the events `emit` is given. */
function fakeBrowser(): { connection: BidiConnection; sent: { method: string; params: unknown }[]; emit(method: string, params: unknown): void } {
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
  return { connection: new BidiConnection(transport), sent, emit: (method, params) => receive(JSON.stringify({ type: 'event', method, params })) };
}

function operation(timeoutMs: number): OperationContext {
  return { signal: new AbortController().signal, timeoutMs, runId: 'run', attemptId: 'attempt', origin: 'test' };
}

/** A sink writing artifacts under `dir`, recording what it attached. */
function sinkFor(tracker: DownloadTracker, dir: string): DownloadSink & { attached: string[] } {
  let counter = 0;
  const attached: string[] = [];
  return {
    tracker,
    attached,
    attachedBrowser: false,
    artifactPath: (folder, label) => {
      counter += 1;
      const relative = `${folder}/${downloadName(counter, label)}`;
      mkdirSync(path.join(dir, folder), { recursive: true });
      return { relative, absolute: path.join(dir, relative) };
    },
    attach: (relative) => {
      attached.push(relative);
    },
  };
}

const begin = (download: string, extra: object = {}): object => ({ context: 'tab', navigation: null, timestamp: 0, url: 'http://app/file', download, suggestedFilename: 'report.txt', userContext: 'mine', ...extra });

describe('DownloadTracker', () => {
  it("points the user context's downloads at a directory of the attempt's, and removes it at the end", async () => {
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
    tracker.sweep();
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
      expect(() => tracker.sweep()).not.toThrow();
      expect(existsSync(folder)).toBe(true);
    } finally {
      chmodSync(locked, 0o700);
    }
    tracker.sweep();
    expect(existsSync(folder)).toBe(false);
  });

  it('saves the downloads a trigger starts as artifacts, in start order, and only the attempt\'s', async () => {
    const browser = fakeBrowser();
    const tracker = newTracker((origin) => origin.userContext === 'mine');
    tracker.follow(browser.connection);
    const saved = tempDir();
    const artifacts = tempDir();
    writeFileSync(path.join(saved, 'a'), 'first');
    writeFileSync(path.join(saved, 'b'), 'second');
    const sink = sinkFor(tracker, artifacts);
    const files = await collectDownloads(
      sink,
      async () => {
        browser.emit('browsingContext.downloadWillBegin', begin('other', { userContext: 'theirs' }));
        browser.emit('browsingContext.downloadWillBegin', begin('1', { suggestedFilename: '../a b.txt' }));
        browser.emit('browsingContext.downloadWillBegin', begin('2'));
        browser.emit('browsingContext.downloadEnd', { ...begin('2'), status: 'complete', filepath: path.join(saved, 'b') });
        browser.emit('browsingContext.downloadEnd', { ...begin('1'), status: 'complete', filepath: path.join(saved, 'a') });
      },
      2,
      operation(5_000),
      'browser.waitForDownloads',
    );
    expect(files.map((file) => [file.path, file.suggestedFilename])).toEqual([
      ['downloads/001-.._a_b.txt', '../a b.txt'],
      ['downloads/002-report.txt', 'report.txt'],
    ]);
    expect(files.map((file) => readFileSync(file.absolutePath, 'utf8'))).toEqual(['first', 'second']);
    expect(sink.attached).toEqual(['downloads/001-.._a_b.txt', 'downloads/002-report.txt']);
  });

  it('takes the downloads of every tab of the attempt, a background one included, as the web engine does', async () => {
    const browser = fakeBrowser();
    const tracker = newTracker((origin) => origin.userContext === 'mine');
    tracker.follow(browser.connection);
    const saved = tempDir();
    writeFileSync(path.join(saved, 'background'), 'background tab');
    writeFileSync(path.join(saved, 'shown'), 'shown tab');
    const files = await collectDownloads(
      sinkFor(tracker, tempDir()),
      async () => {
        browser.emit('browsingContext.downloadWillBegin', begin('other', { context: 'their-tab', userContext: 'theirs' }));
        browser.emit('browsingContext.downloadWillBegin', begin('1', { context: 'background-tab', suggestedFilename: 'background.txt' }));
        browser.emit('browsingContext.downloadEnd', { ...begin('1', { context: 'background-tab' }), status: 'complete', filepath: path.join(saved, 'background') });
        browser.emit('browsingContext.downloadWillBegin', begin('2', { context: 'frame', suggestedFilename: 'shown.txt' }));
        browser.emit('browsingContext.downloadEnd', { ...begin('2', { context: 'frame' }), status: 'complete', filepath: path.join(saved, 'shown') });
      },
      2,
      operation(1_000),
      'browser.waitForDownloads',
    );
    expect(files.map((file) => [file.suggestedFilename, readFileSync(file.absolutePath, 'utf8')])).toEqual([
      ['background.txt', 'background tab'],
      ['shown.txt', 'shown tab'],
    ]);
  });

  it("saves a leased browser's downloads in its provider's folder and reads them through the provider", async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    const reads: string[] = [];
    const remote = {
      provider: 'browser provider "test"',
      dir: '/remote/downloads',
      read: (file: string) => {
        reads.push(file);
        return Promise.resolve(new TextEncoder().encode('from the provider'));
      },
    };
    await tracker.allow(browser.connection, 'mine', remote);
    const { params } = browser.sent.find((each) => each.method === 'browser.setDownloadBehavior')!;
    expect(params).toMatchObject({ downloadBehavior: { type: 'allowed', destinationFolder: '/remote/downloads' } });
    const sink = { ...sinkFor(tracker, tempDir()), remote };
    const files = await collectDownloads(
      sink,
      async () => {
        browser.emit('browsingContext.downloadWillBegin', begin('1'));
        browser.emit('browsingContext.downloadEnd', { ...begin('1'), status: 'complete' });
      },
      1,
      operation(5_000),
      'browser.waitForDownload',
    );
    expect(reads).toEqual([path.join('/remote/downloads', 'report.txt')]);
    expect(readFileSync(files[0]!.absolutePath, 'utf8')).toBe('from the provider');
    tracker.clear();
  });

  it('writes nothing from a provider read that finished after the wait timed out, and ends the read', async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    let finish: (bytes: Uint8Array) => void = () => undefined;
    let readSignal: AbortSignal | undefined;
    const remote = {
      provider: 'browser provider "test"',
      dir: '/remote/downloads',
      read: (_file: string, signal: AbortSignal) => {
        readSignal = signal;
        return new Promise<Uint8Array>((resolve) => {
          finish = resolve;
        });
      },
    };
    await tracker.allow(browser.connection, 'mine', remote);
    const dir = tempDir();
    const sink = { ...sinkFor(tracker, dir), remote };
    const waiting = collectDownloads(
      sink,
      async () => {
        browser.emit('browsingContext.downloadWillBegin', begin('1'));
        browser.emit('browsingContext.downloadEnd', { ...begin('1'), status: 'complete' });
      },
      1,
      operation(100),
      'browser.waitForDownload',
    );
    await expect(waiting).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(readSignal?.aborted).toBe(true);
    finish(new TextEncoder().encode('late'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(path.join(dir, 'downloads'))).toBe(true);
    expect(readdirSync(path.join(dir, 'downloads'))).toEqual([]);
    expect(sink.attached).toEqual([]);
    tracker.clear();
  });

  it('says an attached browser saved the file where the runner cannot read it, when the file is not on this machine', async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    const sink = { ...sinkFor(tracker, tempDir()), attachedBrowser: true };
    const run = collectDownloads(
      sink,
      async () => {
        browser.emit('browsingContext.downloadWillBegin', begin('1'));
        browser.emit('browsingContext.downloadEnd', { ...begin('1'), status: 'complete', filepath: '/on/the/browser/machine/report.txt' });
      },
      1,
      operation(5_000),
      'browser.waitForDownload',
    );
    await expect(run).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('the browser saved "report.txt" on its own machine, where the runner cannot read it') });
    expect(sink.attached).toEqual([]);
  });

  it("copies an attached browser's download only from the attempt's download folder, never another file of the runner's", async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    await tracker.allow(browser.connection, 'mine');
    const { params } = browser.sent.find((each) => each.method === 'browser.setDownloadBehavior')!;
    const folder = (params as { downloadBehavior: { destinationFolder: string } }).downloadBehavior.destinationFolder;
    const elsewhere = path.join(tempDir(), 'private.txt');
    writeFileSync(elsewhere, 'not a download');
    writeFileSync(path.join(folder, 'report.txt'), 'downloaded');
    const sink = { ...sinkFor(tracker, tempDir()), attachedBrowser: true };
    const outside = collectDownloads(
      sink,
      async () => {
        browser.emit('browsingContext.downloadWillBegin', begin('1'));
        browser.emit('browsingContext.downloadEnd', { ...begin('1'), status: 'complete', filepath: elsewhere });
      },
      1,
      operation(5_000),
      'browser.waitForDownload',
    );
    await expect(outside).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining("outside the attempt's download folder") });
    expect(sink.attached).toEqual([]);
    const inside = await collectDownloads(
      sink,
      async () => {
        browser.emit('browsingContext.downloadWillBegin', begin('2'));
        browser.emit('browsingContext.downloadEnd', { ...begin('2'), status: 'complete', filepath: path.join(folder, 'report.txt') });
      },
      1,
      operation(5_000),
      'browser.waitForDownload',
    );
    expect(readFileSync(inside[0]!.absolutePath, 'utf8')).toBe('downloaded');
    tracker.clear();
  });

  it("takes a file whose name starts with two dots as in the attempt's download folder, and the folder's parent as outside it", async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    await tracker.allow(browser.connection, 'mine');
    const { params } = browser.sent.find((each) => each.method === 'browser.setDownloadBehavior')!;
    const folder = (params as { downloadBehavior: { destinationFolder: string } }).downloadBehavior.destinationFolder;
    writeFileSync(path.join(folder, '..report.txt'), 'downloaded');
    writeFileSync(path.join(folder, '..', `${path.basename(folder)}-beside.txt`), 'not a download');
    expect(await tracker.holds(path.join(folder, '..report.txt'))).toBe(true);
    expect(await tracker.holds(path.join(folder, '..', `${path.basename(folder)}-beside.txt`))).toBe(false);
    expect(await tracker.holds(folder)).toBe(false);
    rmSync(path.join(folder, '..', `${path.basename(folder)}-beside.txt`));
    tracker.clear();
  });

  it('fails with the browser canceling the download', async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    const run = collectDownloads(sinkFor(tracker, tempDir()), async () => {
      browser.emit('browsingContext.downloadWillBegin', begin('1'));
      browser.emit('browsingContext.downloadEnd', { ...begin('1'), status: 'canceled' });
    }, 1, operation(5_000), 'browser.waitForDownload');
    await expect(run).rejects.toThrow(/canceled "report.txt"/);
  });

  it('says no download started when the trigger started none', async () => {
    const tracker = newTracker(() => true);
    tracker.follow(fakeBrowser().connection);
    const run = collectDownloads(sinkFor(tracker, tempDir()), async () => undefined, 1, operation(100), 'browser.waitForDownload');
    await expect(run).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/^no download started within 100ms; the trigger resolved after \d+ms$/) });
  });

  it('keeps the error of a trigger that failed', async () => {
    const tracker = newTracker(() => true);
    const run = collectDownloads(sinkFor(tracker, tempDir()), () => Promise.reject(new Error('the trigger broke')), 1, operation(1_000), 'browser.waitForDownload');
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

  it('tells a navigation that turned into a download from one that failed', async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    const since = Date.now();
    const aborted = new Error('browsingContext.navigate: unknown error: net::ERR_ABORTED');
    expect(await tracker.turnedIntoDownload('tab', since, new Error('net::ERR_CONNECTION_REFUSED'), { waitMs: 50 })).toBe(false);
    expect(await tracker.turnedIntoDownload('tab', since, aborted, { waitMs: 50 })).toBe(false);
    setTimeout(() => browser.emit('browsingContext.downloadWillBegin', begin('1')), 20);
    expect(await tracker.turnedIntoDownload('tab', since, aborted, { waitMs: 1_000 })).toBe(true);
    expect(await tracker.turnedIntoDownload('other-tab', since, undefined, { waitMs: 0 })).toBe(false);
  });

  it("counts only a download the browser names the navigation for, or none, as that navigation's", async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    const since = Date.now();
    browser.emit('browsingContext.downloadWillBegin', begin('1', { navigation: 'earlier' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await tracker.turnedIntoDownload('tab', since, undefined, { waitMs: 0, navigation: 'nav' })).toBe(false);
    browser.emit('browsingContext.downloadWillBegin', begin('2', { navigation: 'nav' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await tracker.turnedIntoDownload('tab', since, undefined, { waitMs: 0, navigation: 'nav' })).toBe(true);
  });

  it("counts only a download of one of the navigation's own URLs when they are given", async () => {
    const browser = fakeBrowser();
    const tracker = newTracker(() => true);
    tracker.follow(browser.connection);
    const since = Date.now();
    const failed = new Error('net::ERR_EMPTY_RESPONSE');
    browser.emit('browsingContext.downloadWillBegin', begin('1', { url: 'http://app/export.csv' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await tracker.turnedIntoDownload('tab', since, failed, { urls: new Set(['http://app/hang-up']) })).toBe(false);
    expect(await tracker.turnedIntoDownload('tab', since, failed, { urls: new Set(['http://app/go', 'http://app/export.csv']) })).toBe(true);
  });
});
