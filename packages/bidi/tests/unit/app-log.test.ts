/** The app log's console and error lines, from `log.entryAdded`. */

import { describe, expect, it } from 'vitest';
import { appLogEntry } from '../../src/app-log.ts';

const source = { realm: 'r1', context: 'tab1' };
const frame = { url: 'http://app.test/app.js', functionName: 'render', lineNumber: 11, columnNumber: 4 };

describe('appLogEntry', () => {
  it('tells where a console message was logged from, its line counted from 1', () => {
    expect(appLogEntry({ type: 'console', method: 'log', level: 'info', text: 'hello', timestamp: 0, source, args: [], stackTrace: { callFrames: [frame] } })).toEqual({
      source: 'console',
      level: 'info',
      text: 'hello (at http://app.test/app.js:12)',
    });
  });

  it('writes a warning as a warning, and leaves debug output and the load-failure echo out', () => {
    expect(appLogEntry({ type: 'console', method: 'warn', level: 'warn', text: 'careful', timestamp: 0, source, args: [] })).toEqual({ source: 'console', level: 'warning', text: 'careful' });
    expect(appLogEntry({ type: 'console', method: 'debug', level: 'debug', text: 'noise', timestamp: 0, source, args: [] })).toBeUndefined();
    expect(appLogEntry({ type: 'console', method: 'error', level: 'error', text: 'Failed to load resource: 404', timestamp: 0, source, args: [] })).toBeUndefined();
  });

  it('adds the top frame of an uncaught error', () => {
    expect(appLogEntry({ type: 'javascript', level: 'error', text: 'Error: kaput', timestamp: 0, source, stackTrace: { callFrames: [{ ...frame, url: '' }, frame] } })).toEqual({
      source: 'error',
      level: 'error',
      text: 'Error: kaput at render (http://app.test/app.js:12:5)',
    });
  });
});
