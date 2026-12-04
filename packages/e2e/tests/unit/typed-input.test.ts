/**
 * Which pressed keys count as typed text for the trace cache's typed run: a
 * bare printable key and `Space` type their character, so a code split by a
 * Space press still joins; other named keys and chords type nothing.
 */

import { describe, expect, it } from 'vitest';
import { typedInput } from '@e2e-dev/core/lib/agent/actions';

describe('typedInput', () => {
  it.each([
    ['7', '7'],
    [' ', ' '],
    ['Space', ' '],
  ])('judges pressKey %j as typing %j', (key, value) => {
    expect(typedInput({ name: 'pressKey', key })).toEqual({ value });
  });

  it.each(['Enter', 'Tab', 'Control+a', 'Shift+Space'])('judges pressKey %j as typing nothing', (key) => {
    expect(typedInput({ name: 'pressKey', key })).toBeUndefined();
  });
});
