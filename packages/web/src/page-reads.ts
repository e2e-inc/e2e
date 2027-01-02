import {
  Deadline,
  EngineError,
  pollCondition,
  raceAbort,
  rejectUnknownOptions,
  TestError,
  timeoutOption,
  toTextPattern,
  withTimeout,
  type EngineCall,
  type EngineStepFactory,
} from '@e2e-dev/core/engine';
import { urlPattern } from '@e2e-dev/dom';
import type { WebScreen } from './fixtures.ts';
import { patternLabel } from './route-pattern.ts';

type Options = { timeout?: number } | undefined;

interface BrowserSample {
  readonly matches: boolean | undefined;
  readonly observed: string;
}

async function poll(call: EngineCall, name: string, label: string, read: (call: EngineCall) => Promise<BrowserSample>): Promise<void> {
  const deadline = new Deadline(call.timeoutMs);
  let last: BrowserSample | undefined;
  await pollCondition({
    deadline,
    signal: call.signal,
    negated: false,
    evaluate: async () => {
      last = await read({ ...call, timeoutMs: Math.max(1, deadline.remaining()) });
      return last.matches;
    },
    onTimeout: (cause) =>
      new TestError(
        'ASSERTION_FAILED',
        `${name} failed\nexpected: ${label}\nobserved: ${last?.observed ?? 'nothing'}`,
        cause === undefined ? undefined : { cause },
      ),
  });
}

export function waitForUrlStep(
  readUrl: (call: EngineCall) => Promise<string>,
  step: EngineStepFactory,
  resolveUrl: (url: string) => string,
  watchUrl?: (call: EngineCall, seen: (url: string) => void, onReset: () => void) => (() => void) | undefined,
): WebScreen['waitForURL'] {
  const name = 'screen.waitForURL';
  return step<[url: string | RegExp, options?: Options], void>(
    { name, label: (pattern) => patternLabel(pattern), verifies: true, timeout: (_url, options) => timeoutOption(options) ?? 'test' },
    async (call, url, options) => {
      rejectUnknownOptions(name, options, ['timeout']);
      const { matches, label } = urlPattern(toTextPattern(url), () => resolveUrl(''));
      const polled = (pollCall: EngineCall): Promise<void> => poll(pollCall, name, `URL ${label}`, async (read) => {
        const current = await readUrl(read);
        return { matches: matches(current), observed: `URL ${current}` };
      });
      if (watchUrl === undefined) return polled(call);
      const deadline = new Deadline(call.timeoutMs);
      let observed: string | undefined;
      const timeoutError = (): TestError =>
        new TestError('ASSERTION_FAILED', `${name} failed\nexpected: URL ${label}\nobserved: ${observed === undefined ? 'nothing' : `URL ${observed}`}`);
      let matched!: () => void;
      let reset!: () => void;
      let isMatched = false;
      let isReset = false;
      const seen = new Promise<'matched'>((resolve) => {
        matched = () => {
          isMatched = true;
          resolve('matched');
        };
      });
      const resetSignal = new Promise<'reset'>((resolve) => {
        reset = () => {
          isReset = true;
          resolve('reset');
        };
      });
      const unwatch = watchUrl(call, (current) => {
        observed = current;
        if (matches(current)) matched();
      }, reset);
      if (unwatch === undefined) return polled(call);
      const stopInitial = new AbortController();
      const initialSignal = AbortSignal.any([call.signal, stopInitial.signal]);
      const initialRead = readUrl({ ...call, signal: initialSignal, timeoutMs: Math.max(1, deadline.remaining()) });
      initialRead.catch(() => undefined);
      let outcome: 'matched' | 'reset' = 'matched';
      try {
        const first = await Promise.race([
          initialRead.then((value) => ({ kind: 'initial' as const, value })),
          seen.then(() => ({ kind: 'matched' as const })),
        ]);
        if (first.kind === 'matched' || isMatched) return;
        observed ??= first.value;
        if (matches(first.value)) return;
        if (isReset) {
          outcome = 'reset';
        } else {
          if (deadline.expired()) throw timeoutError();
          try {
            outcome = await withTimeout(
              raceAbort(Promise.race([seen, resetSignal]), call.signal, name),
              deadline.remaining(),
              timeoutError,
            );
          } catch (cause) {
            if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') throw timeoutError();
            throw cause;
          }
        }
      } catch (cause) {
        if (isMatched) return;
        if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') throw timeoutError();
        if (!isReset) throw cause;
        outcome = 'reset';
      } finally {
        stopInitial.abort();
        unwatch();
      }
      if (outcome === 'reset') {
        if (deadline.expired()) throw timeoutError();
        return polled({ ...call, timeoutMs: Math.max(1, deadline.remaining()) });
      }
    },
  );
}
