/**
 * The app log: what an engine reports the app did on its own is checked at
 * the session seam and waits for a step recorder to take it. A log line goes
 * to the attempt's app log with the step that was running, else the last
 * one, redacted and bounded; where the app went is an event of that step.
 */

import { describe, expect, it } from 'vitest';
import { createEngineSession } from '@e2e-dev/core/lib/engine/session';
import type { AppLogEntry } from '@e2e-dev/core/lib/engine/index';
import type { AppEvent } from '@e2e-dev/core/lib/engine/surface';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { MAX_EVENT_DETAIL_CHARS, StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { redactClipped } from '@e2e-dev/core/lib/run/redact-app-log';
import { stubEngine } from '../helpers/fake-engine.ts';

const ERROR: AppLogEntry = { source: 'console', level: 'error', text: 'boom' };
const log = (entry: AppLogEntry): AppEvent => ({ kind: 'log', entry });

describe('StepRecorder.recordAppEvent', () => {
  it('keeps a line with the running step, a late one with the last step, and an early one with none', async () => {
    const steps = new StepRecorder('attempt');
    steps.recordAppEvent(log({ source: 'network', level: 'warning', text: 'GET /favicon.ico 404' }), '2026-01-01T00:00:00.000Z');
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent(log(ERROR));
    });
    steps.recordAppEvent(log({ source: 'error', level: 'error', text: 'TypeError:   x\n  is undefined' }));
    expect(steps.appLog().map(({ source, level, text, step }) => ({ source, level, text, step }))).toEqual([
      { source: 'network', level: 'warning', text: 'GET /favicon.ico 404', step: undefined },
      { source: 'console', level: 'error', text: 'boom', step: 0 },
      { source: 'error', level: 'error', text: 'TypeError: x is undefined', step: 0 },
    ]);
    expect(steps.all()[0]!.events).toEqual([]);
  });

  it('keeps a line made inside a running step with that step, though a later one started since', async () => {
    const steps = new StepRecorder('attempt');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const first = steps.run('app', 'app.open', '/', async () => {
      await held;
      steps.recordAppEvent(log(ERROR));
    });
    const second = steps.run('screen', 'screen.tap', 'Save', async () => undefined);
    await second;
    release();
    await first;
    expect(steps.appLog().map((entry) => entry.step)).toEqual([0]);
  });

  it('redacts a line before cutting it to the report bound, and counts errors and info apart against their caps', async () => {
    const steps = new StepRecorder('attempt', { redact: (text) => text.replaceAll('hunter2', '[secret]') });
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent(log({ source: 'console', level: 'error', text: `${'x'.repeat(295)}hunter2 and more` }));
      for (let index = 0; index < 300; index += 1) steps.recordAppEvent(log(ERROR));
      for (let index = 0; index < 150; index += 1) steps.recordAppEvent(log({ source: 'console', level: 'info', text: `tick ${index}` }));
    });
    const logged = steps.appLog();
    expect(logged.filter((entry) => entry.level === 'error')).toHaveLength(200);
    expect(logged.filter((entry) => entry.level === 'info')).toHaveLength(100);
    expect(logged[0]!.text).toBe(`${'x'.repeat(295)}[sec…`);
  });

  it('tells where the app went under the running step, and one before the first step under it', async () => {
    const steps = new StepRecorder('attempt');
    steps.recordAppEvent({ kind: 'navigation', line: 'navigated to /login' });
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent({ kind: 'navigation', line: 'the app opened a new tab at /help; the test stays on its page' });
    });
    expect(steps.all()[0]!.events.map(({ kind, detail }) => ({ kind, detail }))).toEqual([
      { kind: 'navigation', detail: 'navigated to /login' },
      { kind: 'navigation', detail: 'the app opened a new tab at /help; the test stays on its page' },
    ]);
    expect(steps.appLog()).toEqual([]);
  });

  it('holds no more navigations before the first step than a step takes events', async () => {
    const steps = new StepRecorder('attempt', { maxEventsPerStep: 3 });
    for (let index = 0; index < 10; index += 1) steps.recordAppEvent({ kind: 'navigation', line: `navigated to /${index}` });
    await steps.run('app', 'app.open', '/', async () => undefined);
    expect(steps.all()[0]!.events.map((event) => event.detail)).toEqual(['navigated to /0', 'navigated to /1', 'navigated to /2']);
  });
});

describe('the session app log route', () => {
  it('holds lines and navigations until a sink is routed, drops malformed ones, and sends later ones straight through', () => {
    const session = createEngineSession({ engine: stubEngine('web'), targetName: 'web' });
    session.appLog.push(ERROR);
    session.appLog.navigated('navigated to /login');
    session.appLog.push({ source: 'stdout', level: 'error', text: 'not a source' } as unknown as AppLogEntry);
    session.appLog.push({ source: 'navigation', level: 'info', text: 'no longer a source' } as unknown as AppLogEntry);
    session.appLog.push({ source: 'console', level: 'error', text: '   ' });
    session.appLog.navigated('  ');
    const heard: string[] = [];
    session.appLog.route((event) => heard.push(event.kind === 'log' ? event.entry.text : `↪ ${event.line}`));
    session.appLog.push({ source: 'network', level: 'warning', text: 'late' });
    expect(heard).toEqual(['boom', '↪ navigated to /login', 'late']);
  });

  it('holds each kind within its own quota before a sink is routed, so chatter never crowds out an error', () => {
    const session = createEngineSession({ engine: stubEngine('web'), targetName: 'web' });
    for (let index = 0; index < 400; index += 1) session.appLog.push({ source: 'console', level: 'info', text: `tick ${index}` });
    for (let index = 0; index < 80; index += 1) session.appLog.navigated(`navigated to /${index}`);
    session.appLog.push(ERROR);
    const heard: AppEvent[] = [];
    session.appLog.route((event) => heard.push(event));
    expect(heard.filter((event) => event.kind === 'log' && event.entry.level === 'info')).toHaveLength(100);
    expect(heard.filter((event) => event.kind === 'navigation')).toHaveLength(50);
    expect(heard.at(-1)).toEqual({ kind: 'log', entry: ERROR });
  });
});

describe('redactClipped', () => {
  /** What `redactClipped` reads of a ledger, as the agent runtime hands it over. */
  const view = (ledger: SecretLedger) => ({ redact: ledger.redact, redactCut: ledger.redactCut, secretNames: () => ledger.entries().map(([name]) => name) });

  const TOKEN = 'tok_9f3a7c21e8b04d5a';

  it('rewrites the head of a value registered after its line was cut, and keeps the cut mark', () => {
    const ledger = new SecretLedger();
    const steps = new StepRecorder('attempt', { redact: ledger.redact });
    // The token straddles the report bound, so the recorded line keeps only its head.
    const text = `${'x'.repeat(MAX_EVENT_DETAIL_CHARS - 12)} ${TOKEN} rest`;
    steps.recordAppEvent(log({ source: 'console', level: 'error', text }));
    const recorded = steps.appLog()[0]!.text;
    expect(recorded.endsWith('…')).toBe(true);
    expect(recorded).toContain(TOKEN.slice(0, 10));
    ledger.register('oauth', TOKEN);
    // Whole-value redaction misses the head; the cut-aware pass does not.
    expect(ledger.redact(recorded)).toContain(TOKEN.slice(0, 10));
    const again = redactClipped(recorded, view(ledger));
    expect(again).not.toContain(TOKEN.slice(0, 8));
    expect(again.endsWith('…')).toBe(true);
  });

  it('drops the word a cut stopped inside, so a value the app percent-encoded loses its head too', () => {
    const value = 'ab/cdefghijklmnop';
    const ledger = new SecretLedger();
    const steps = new StepRecorder('attempt', { redact: ledger.redact });
    const request = `GET http://app.test/cb?code=${encodeURIComponent(value)} 500`;
    steps.recordAppEvent(log({ source: 'network', level: 'error', text: `${'x'.repeat(MAX_EVENT_DETAIL_CHARS - request.length + 6)} ${request}` }));
    const recorded = steps.appLog()[0]!.text;
    expect(recorded).toContain('ab%2Fcdefghijk');
    ledger.register('oauth', value);
    // No prefix match reads the encoded spelling; the cut word goes whole, and the text before it stays.
    expect(ledger.redactCut(recorded.slice(0, -1))).toContain('ab%2Fcdefghijk');
    const again = redactClipped(recorded, view(ledger));
    expect(again).not.toContain('ab%2F');
    expect(again.endsWith(' GET …')).toBe(true);
  });

  it("drops the whole cut word, whatever delimiters a serializer leaves in it", () => {
    // `encodeURIComponent` keeps quotes and parentheses; base64 keeps slashes, plus signs, and equals signs.
    for (const value of ["it's(secret)value-xyz", 'c2VjcmV0/dmFsdWUr+abc==']) {
      const ledger = new SecretLedger();
      const steps = new StepRecorder('attempt', { redact: ledger.redact });
      const tail = ` POST http://app.test/x?t=${encodeURIComponent(value)}`;
      steps.recordAppEvent(log({ source: 'network', level: 'error', text: `${'x'.repeat(MAX_EVENT_DETAIL_CHARS - tail.length + 5)}${tail}` }));
      ledger.register('token', value);
      const again = redactClipped(steps.appLog()[0]!.text, view(ledger));
      expect(again).not.toContain(encodeURIComponent(value).slice(0, 6));
      expect(again).not.toContain(value.slice(0, 6));
      // A head the prefix match reads becomes a marker, which stays; any other cut word goes.
      expect(again).toMatch(/ POST (<secret:token>)?…$/);
    }
  });

  it('keeps a whole marker the cut word ends with, and drops what comes before it in the word', () => {
    const ledger = new SecretLedger([['token', TOKEN]]);
    const cut = `${'x'.repeat(MAX_EVENT_DETAIL_CHARS - 29)} GET /cb?code=<secret:token>…`;
    expect(cut.length).toBe(MAX_EVENT_DETAIL_CHARS);
    expect(redactClipped(cut, view(ledger))).toBe(`${'x'.repeat(MAX_EVENT_DETAIL_CHARS - 29)} GET <secret:token>…`);
  });

  it('drops marker-shaped text the app wrote under a name the ledger does not hold', () => {
    const ledger = new SecretLedger([['token', TOKEN]]);
    // The app logged a marker-shaped word whose name is an encoded value, and the cut fell right after it.
    const word = `<secret:${encodeURIComponent('ab/cdefghijklmno')}>`;
    const cut = `${'x'.repeat(MAX_EVENT_DETAIL_CHARS - word.length - 6)} GET ${word}…`;
    expect(cut.length).toBe(MAX_EVENT_DETAIL_CHARS);
    ledger.register('late', 'ab/cdefghijklmnop');
    expect(redactClipped(cut, view(ledger)).endsWith(' GET …')).toBe(true);
    // A registered value's own marker at the cut stays.
    expect(redactClipped(cut.replace(word, '<secret:late>'), view(ledger)).endsWith(' GET <secret:late>…')).toBe(true);
  });

  it("keeps an app's own trailing ellipsis on a line the bound did not cut", () => {
    const ledger = new SecretLedger();
    expect(redactClipped('Saving…', view(ledger))).toBe('Saving…');
    expect(redactClipped('Upload failed, retrying…', view(ledger))).toBe('Upload failed, retrying…');
  });

  it('redacts an uncut line by whole values only', () => {
    const ledger = new SecretLedger();
    ledger.register('oauth', TOKEN);
    expect(redactClipped(`GET /cb?code=${TOKEN} 500`, view(ledger))).not.toContain(TOKEN);
    // A line that merely ends with the start of a value was not cut, so its tail is left alone.
    expect(redactClipped(`saw ${TOKEN.slice(0, 9)}`, view(ledger))).toBe(`saw ${TOKEN.slice(0, 9)}`);
  });
});
