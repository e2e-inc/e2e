import type { Script } from 'chromium-bidi/out/Default/gen/src/protocol/protocol.js';
import { describe, expect, it } from 'vitest';
import { getRemoteValuesText } from '../../src/launch/log-helper.ts';

/** A string argument, as Chromium's mapper serializes it. */
const text = (value: string): Script.RemoteValue => ({ type: 'string', value });

/** A number argument, as Chromium's mapper serializes it. */
const number = (value: number): Script.RemoteValue => ({ type: 'number', value });

/** The text Chromium's mapper logs for a console call with these arguments. */
const logged = (...args: Script.RemoteValue[]): string => getRemoteValuesText(args, true);

describe('the text a console call logs on Chromium', () => {
  it('joins the arguments with spaces when the first one has no format specifiers', () => {
    expect(logged(text('state'), { type: 'object', value: [['a', number(1)]] })).toBe('state Object(1)');
  });

  it('joins the arguments with spaces when the first one is not a string', () => {
    expect(logged(number(42), text('%s'))).toBe('42 %s');
  });

  it('fills %s, %d, %i, and %f with their arguments', () => {
    expect(logged(text('%s and %d, %i, %f'), text('one'), number(2.5), text('3'), number(4.5))).toBe('one and 2, 3, 4.5');
  });

  it('fills %o and %O with the arguments as JSON', () => {
    expect(logged(text('%o %O'), { type: 'object', value: [['a', { type: 'array', value: [number(1), number(2)] }]] }, text('b'))).toBe('{"a":[1,2]} "b"');
  });

  it('logs the text without the style when a %c call has more arguments than specifiers', () => {
    expect(logged(text('%cstack'), text('color: red'), text('extra'))).toBe('stack extra');
  });

  it('keeps a specifier with no argument left as written', () => {
    expect(logged(text('https://example.com/%d0%bf'))).toBe('https://example.com/%d0%bf');
    expect(logged(text('%s and %s'), text('one'))).toBe('one and %s');
  });

  it('writes %% as one % that takes no argument', () => {
    expect(logged(text('100%%'))).toBe('100%');
    expect(logged(text('escaped %%s %s'), text('one'), text('two'))).toBe('escaped %s one two');
  });

  it('formats the text %s inserts with the arguments left', () => {
    expect(logged(text('%s!'), text('%s %s'), text('Hello'), text('World'))).toBe('Hello World!');
    expect(logged(text('%s'), text('%d'), number(5))).toBe('5');
  });

  it('does not format the text %o inserts', () => {
    expect(logged(text('%o'), text('%s'), text('x'))).toBe('"%s" x');
  });

  it('takes an argument and writes nothing for %_', () => {
    expect(logged(text('This is%_ some %_text!'), number(1), number(2), number(3))).toBe('This is some text! 3');
  });

  it('logs an object that holds the same object twice with %o', () => {
    const shared: Script.RemoteValue = { type: 'object', value: [['k', number(1)]], internalId: 'shared' };
    expect(logged(text('%o'), { type: 'object', value: [['x', shared], ['y', { type: 'object', internalId: 'shared' }]] })).toBe('Object(2)');
  });

  it('logs an object that refers to itself with %o, and the arguments after it', () => {
    const self: Script.RemoteValue = { type: 'object', value: [['n', number(1)], ['self', { type: 'object', internalId: 'self' }]], internalId: 'self' };
    expect(logged(text('%o'), self, text('extra'))).toBe('Object(2) extra');
  });

  it('joins the arguments with spaces, unformatted, when asked for plain text', () => {
    expect(getRemoteValuesText([text('%s!'), text('one')], false)).toBe('%s! one');
  });
});
