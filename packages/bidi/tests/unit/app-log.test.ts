/** The app log's console and error events, from `log.entryAdded`. */

import { describe, expect, it } from 'vitest';
import { appLogEvent } from '../../src/app-log.ts';

const source = { realm: 'r1', context: 'tab1' };
const frame = { url: 'http://app.test/app.js', functionName: 'render', lineNumber: 11, columnNumber: 4 };

describe('appLogEvent', () => {
  it('tells where a console message was logged from, its line counted from 1', () => {
    expect(appLogEvent({ type: 'console', method: 'log', level: 'info', text: 'hello', timestamp: 0, source, args: [], stackTrace: { callFrames: [frame] } })).toEqual({
      type: 'console',
      level: 'info',
      text: 'hello (at http://app.test/app.js:12)',
    });
  });

  it('writes a warning as a warning, and leaves debug output and the load-failure echo out', () => {
    expect(appLogEvent({ type: 'console', method: 'warn', level: 'warn', text: 'careful', timestamp: 0, source, args: [] })).toEqual({ type: 'console', level: 'warning', text: 'careful' });
    expect(appLogEvent({ type: 'console', method: 'debug', level: 'debug', text: 'noise', timestamp: 0, source, args: [] })).toBeUndefined();
    expect(appLogEvent({ type: 'console', method: 'error', level: 'error', text: 'Failed to load resource: 404', timestamp: 0, source, args: [] })).toBeUndefined();
  });

  it('adds the top frame of an uncaught error', () => {
    expect(appLogEvent({ type: 'javascript', level: 'error', text: 'Error: kaput', timestamp: 0, source, stackTrace: { callFrames: [{ ...frame, url: '' }, frame] } })).toEqual({
      type: 'pageError',
      text: 'Error: kaput at render (http://app.test/app.js:12:5)',
    });
  });
});
