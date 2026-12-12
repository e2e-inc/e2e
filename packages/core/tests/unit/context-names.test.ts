import { describe, expect, it } from 'vitest';
import { ContextNames } from '../../src/run/made-contexts.ts';

describe('ContextNames', () => {
  it('gives a failed opening\'s count back, so the next context of the name takes its key', () => {
    const names = new ContextNames();
    names.take('buyer').release();
    names.take('buyer').giveBack();
    expect(names.take('buyer').key).toBe('buyer~2');
  });

  it('keeps a retry\'s key its own when the failed opening it replaced gives its count back after it', () => {
    const names = new ContextNames();
    names.take('buyer').release();
    const failed = names.take('buyer');
    // A failed opening frees the name before it gives the count back: a retry takes it in between.
    failed.release();
    const retry = names.take('buyer');
    failed.giveBack();
    retry.release();
    expect(retry.key).toBe('buyer~3');
    expect(names.take('buyer').key).toBe('buyer~4');
  });

  it('takes a context-<n> the test named, and skips it for an unnamed context', () => {
    const names = new ContextNames();
    names.take('Context-1');
    expect(names.takeUnnamed().name).toBe('context-2');
    expect(names.takeUnnamed().name).toBe('context-3');
  });

  it('refuses a context-<n> an unnamed context holds open, and skips one used before', () => {
    const names = new ContextNames();
    const unnamed = names.takeUnnamed();
    expect(unnamed.name).toBe('context-1');
    expect(() => names.take('context-1')).toThrow(/still open/);
    unnamed.release();
    expect(names.takeUnnamed().name).toBe('context-2');
    expect(names.take('context-1').key).toBe('context-1~2');
  });

  it('gives a failed unnamed opening its name back', () => {
    const names = new ContextNames();
    names.takeUnnamed().giveBack();
    expect(names.takeUnnamed().name).toBe('context-1');
  });
});
