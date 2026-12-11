/**
 * The app log's console and error events, from WebDriver BiDi's
 * `log.entryAdded`, written the way `@e2e-dev/web` writes them: a console
 * message with where it was logged from, an exception nothing caught with
 * the top frame of its stack. Requests that failed and responses with an
 * error status come from the network (`network.ts`).
 */

import type { EngineEvent } from '@e2e-dev/core/engine';
import type { BidiEventParams } from './protocol/connection.ts';

type LogEntry = BidiEventParams<'log.entryAdded'>;
type StackFrame = NonNullable<LogEntry['stackTrace']>['callFrames'][number];

/** One console or uncaught-error event emitted to `EngineOpenOptions.onEvent`. */
export type LogEngineEvent = Extract<EngineEvent, { type: 'console' | 'pageError' }>;

/** Console methods worth a line; `debug` and the rest are the app talking to itself. */
const CONSOLE_LEVELS: Readonly<Record<string, 'error' | 'warning' | 'info'>> = {
  error: 'error',
  assert: 'error',
  warn: 'warning',
  warning: 'warning',
  log: 'info',
  info: 'info',
};

/** Chrome's console echo of a failed load, which the network lines already tell. */
const LOAD_ECHO = 'Failed to load resource:';

/** The engine event one log entry is, or undefined for one not worth a line. */
export function appLogEvent(entry: LogEntry): LogEngineEvent | undefined {
  const text = entry.text ?? '';
  const top = entry.stackTrace?.callFrames.find((frame) => frame.url !== '');
  if (entry.type === 'javascript') {
    return { type: 'pageError', text: top === undefined ? text : `${text} at ${frameLine(top)}` };
  }
  if (entry.type !== 'console') return { type: 'console', level: levelOf(entry.level), text };
  const level = CONSOLE_LEVELS[(entry as { readonly method?: string }).method ?? ''];
  if (level === undefined || text.startsWith(LOAD_ECHO)) return undefined;
  return { type: 'console', level, text: top === undefined ? text : `${text} (at ${top.url}:${String(top.lineNumber + 1)})` };
}

/** `render (https://app.test/app.js:12:5)`: one stack frame, its line and column counted from 1. */
function frameLine(frame: StackFrame): string {
  const where = `${frame.url}:${String(frame.lineNumber + 1)}:${String(frame.columnNumber + 1)}`;
  return frame.functionName === '' ? where : `${frame.functionName} (${where})`;
}

/** A BiDi log level as the app log names it. */
function levelOf(level: LogEntry['level']): 'error' | 'warning' | 'info' {
  return level === 'error' ? 'error' : level === 'warn' ? 'warning' : 'info';
}
