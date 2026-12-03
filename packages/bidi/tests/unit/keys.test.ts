import { describe, expect, it } from 'vitest';
import { hasKey, parseChord } from '../../src/input.ts';

describe('parseChord', () => {
  it('reads a key alone and after modifiers', () => {
    expect(parseChord('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(parseChord('Control+Shift+ArrowLeft')).toEqual({ key: 'ArrowLeft', modifiers: ['Control', 'Shift'] });
  });

  it('reads the plus key alone and after a modifier', () => {
    expect(parseChord('+')).toEqual({ key: '+', modifiers: [] });
    expect(parseChord('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
  });

  it('turns a code key into the character it types, shifted when Shift is held', () => {
    expect(parseChord('KeyA')).toEqual({ key: 'a', modifiers: [] });
    expect(parseChord('Shift+KeyA')).toEqual({ key: 'A', modifiers: ['Shift'] });
    expect(parseChord('Shift+Digit1')).toEqual({ key: '!', modifiers: ['Shift'] });
  });

  it('refuses an empty chord, a trailing plus, an unknown key, and a repeated modifier', () => {
    expect(parseChord('')).toBeUndefined();
    expect(parseChord('Shift+')).toBeUndefined();
    expect(parseChord('a+')).toBeUndefined();
    expect(parseChord('NoSuchKey')).toBeUndefined();
    expect(parseChord('Shift+Shift+a')).toBeUndefined();
    expect(parseChord('a+b')).toBeUndefined();
  });

  it('knows the numpad and the sided modifiers', () => {
    for (const key of ['NumpadEnter', 'NumpadDecimal', 'Numpad0', 'ShiftLeft', 'ControlRight', 'Meta']) expect(hasKey(key)).toBe(true);
  });
});
