import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertDigest, alertsOn, AlertWatch } from '../../src/agent/alert-watch.ts';
import { prepareObservation } from '../../src/agent/observation.ts';
import type { SemanticNode } from '../../src/engine/surface.ts';

const node = (id: string, fields: Partial<SemanticNode>): SemanticNode => ({ ref: { id, revision: 'r1' }, ...fields });
const textsOn = (alert: SemanticNode): readonly string[] => alertsOn(prepareObservation(
  { kind: 'semantic', root: { id: 'root', revision: 'r1' }, revision: 'r1', capturedAt: '2027-01-01T00:00:00.000Z', truncated: false, viewport: { width: 400, height: 800 }, tree: node('root', { role: 'screen', children: [alert] }) },
  { redact: (text) => text, maxBytes: 10_000 },
)).map(({ text }) => text);

describe('what an alert says', () => {
  it('reads its title, the nodes inside it, and its value, each text once', () => {
    const inside = [node('body', { role: 'text', text: 'Payment failed' }), node('field', { role: 'textbox', value: 'typed' }), node('gone', { role: 'text', text: 'Old', states: { hidden: true } })];
    expect(textsOn(node('a', { role: 'alert', name: 'Order update', text: 'Order update', children: inside }))).toEqual(['Order update Payment failed']);
    expect(textsOn(node('a', { role: 'alert', value: 'Payment failed' }))).toEqual(['Payment failed']);
    expect(textsOn(node('a', { role: 'alert' }))).toEqual([]);
  });

  it.each([
    ['a number', 'Order 12 placed', 'Order 1,300.50 placed', true],
    ['a code', 'Order AB12 placed', 'Order 9XK placed', true],
    ['an id', 'Job 3f2a9c1e-abcd-4bcd-8def-abcdefabcdef done', 'Job 11112222-3333-4444-5555-666677778888 done', true],
    ['the words beside a number', 'Order 12 placed', 'Order 12 failed', false],
    ['the words joined to a number in Japanese', '注文123を受け付けました', '注文123に失敗しました', false],
  ])('compares two alerts that differ in %s', (_what, recorded, shown, same) => {
    expect(alertDigest(shown, []) === alertDigest(recorded, [])).toBe(same);
  });

  it('reads the value of a param as that param', () => {
    const digest = (text: string, value: string) => alertDigest(text, [{ pointer: '/team', value }]);
    expect(digest('Team Acme created', 'Acme')).toBe(digest('Team Globex created', 'Globex'));
    expect(digest('Team Acme created', 'Acme')).not.toBe(digest('Team Acme created', 'Globex'));
  });
});

describe('looks for an alert the recording does not know', () => {
  const { signal } = new AbortController();
  const watching = (...screens: readonly (readonly string[] | Promise<readonly string[]>)[]) => {
    const left = [...screens];
    const glance = vi.fn(async () => (await (left.shift() ?? [])).map((text) => ({ text, listed: true })));
    return { glance, watch: new AlertWatch({ glance, expected: new Set(['Order placed']), digest: (text) => text }) };
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const waits = async (watch: AlertWatch, times: number): Promise<void> => {
    for (let at = 0; at < times; at += 1) {
      vi.advanceTimersByTime(1_000);
      await watch.whileWaiting(signal, 5_000);
    }
  };

  it('keeps an alert one look confirmed when a slower look ends without it', async () => {
    let end = (_texts: readonly string[]): void => undefined;
    const slow = new Promise<readonly string[]>((resolve) => { end = resolve; });
    const { watch } = watching(['Payment failed'], ['Payment failed'], slow, ['Payment failed']);
    const looks = [watch.look(signal), watch.look(signal)];
    await looks[1];
    end([]);
    await looks[0];
    expect(watch.unexpected).toBe('Payment failed');
  });

  it('finds the alert that stays beside one that keeps changing', async () => {
    const { watch } = watching(['Fetching tax', 'Payment failed'], ['Refreshing prices', 'Payment failed']);
    await waits(watch, 2);
    expect(watch.unexpected).toBe('Payment failed');
  });

  it('forgets a flicker once a look between two checks was clean', async () => {
    const { watch } = watching(['Updating'], ['Order placed'], ['Updating'], []);
    await waits(watch, 1);
    await watch.beforeAction(signal);
    await waits(watch, 2);
    expect(watch.unexpected).toBeUndefined();
  });

  it.each([
    ['another action ended', (watch: AlertWatch) => watch.actionEnded()],
    ['the action waited for its control', () => void vi.advanceTimersByTime(1_000)],
  ])('looks again before sending when %s since the last look', async (_when, passes) => {
    const { glance, watch } = watching([], ['Payment failed'], ['Payment failed']);
    await watch.beforeAction(signal);
    await watch.beforeSending(signal);
    expect(glance).toHaveBeenCalledOnce();
    passes(watch);
    await expect(watch.beforeSending(signal)).rejects.toThrow('"Payment failed"');
  });
});

describe('a look for alerts while a check waits', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives most of the time left to the check when the screen reads slowly', async () => {
    const glance = vi.fn((signal: AbortSignal) => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    }));
    const watch = new AlertWatch({ glance, expected: new Set(), digest: (text) => text });
    const startedAt = Date.now();
    const looked = watch.whileWaiting(new AbortController().signal, 400);
    await vi.runAllTimersAsync();
    await looked;
    await watch.whileWaiting(new AbortController().signal, 300);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(100);
    expect(glance).toHaveBeenCalledOnce();
  });
});
