/** What `toThrow` compares: a thrown value or a rejection against the caller's expectation. */

import { equals, isAsymmetric, iterableEquality } from '@vitest/expect';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { testPattern } from '@e2e-dev/core/lib/internal/regexp';
import type { ThrowExpectation } from '@e2e-dev/core/lib/types';
import { format } from './format.ts';

/** A thrown value's message as Jest reads it: its `message` when that is a string, else the value as text. */
function messageOf(value: unknown): string {
  const message = (value as { message?: unknown } | null | undefined)?.message;
  if (typeof message === 'string') return message;
  return typeof value === 'object' && value !== null ? format(value) : String(value);
}

/** A value with a string `message`: an error, or what stands in for one. */
function hasMessage(value: unknown): value is { readonly message: string; readonly cause?: unknown } {
  return typeof value === 'object' && value !== null && typeof (value as { message?: unknown }).message === 'string';
}

/**
 * Whether two errors have the same message and the same `cause` chain. A
 * cause may be any value: one with a message is compared the way the error
 * is, any other by `toEqual` rules, so `401` is not `'401'`. A `null` or
 * `undefined` cause is no cause.
 */
function sameError(wanted: unknown, got: unknown): boolean {
  const seen = new Set<unknown>();
  for (;;) {
    if (!hasMessage(wanted) || !hasMessage(got)) return equals(wanted, got, [iterableEquality]);
    if (wanted.message !== got.message) return false;
    // A chain that came back to itself has been compared.
    if (seen.has(wanted)) return true;
    seen.add(wanted);
    if (wanted.cause == null || got.cause == null) return wanted.cause == null && got.cause == null;
    [wanted, got] = [wanted.cause, got.cause];
  }
}

/** `value instanceof expected`, with a value that is not a class refused by the matcher's name. */
export function isInstance(matcher: string, value: unknown, expected: unknown): boolean {
  if (typeof expected === 'function') {
    // A class that answers `instanceof` itself is asked about the value only: its check may not hold for another object.
    if ((expected as { [Symbol.hasInstance]?: unknown })[Symbol.hasInstance] !== Function.prototype[Symbol.hasInstance]) {
      return value instanceof expected;
    }
    try {
      // A primitive on the left is false before the right side is looked at, so an object asks first.
      void ({} instanceof expected);
      return value instanceof expected;
    } catch {
      // an arrow function or a method has no prototype to test against
    }
  }
  throw new TestError('INVALID_ARGUMENT', `${matcher} takes a class, got ${format(expected)}`);
}

/** How the expectation reads after "to throw" in a failure; empty when any thrown value passes. */
export function describeExpected(expected: ThrowExpectation | undefined): string {
  if (expected === undefined) return '';
  if (typeof expected === 'string') return ` an error with a message containing ${format(expected)}`;
  if (expected instanceof RegExp) return ` an error with a message matching ${format(expected)}`;
  if (typeof expected === 'function') return ` an instance of ${expected.name || 'the class'}`;
  if (isAsymmetric(expected)) return ` a value matching ${format(expected)}`;
  if (hasMessage(expected)) {
    const cause = expected.cause == null ? '' : ` and the cause ${format(expected.cause)}`;
    return ` an error with the message ${format(expected.message)}${cause}`;
  }
  throw new TestError(
    'INVALID_ARGUMENT',
    `toThrow takes a string, a RegExp, an error class, an error, or an asymmetric matcher, got ${format(expected)}`,
  );
}

/**
 * Jest's rules: a string is a substring of the message, a RegExp tests it, a
 * class is `instanceof`, and an error must have the same message and the
 * same `cause` chain. A thrown value that is not an error is read by its text.
 */
export function matchesThrown(thrown: unknown, expected: ThrowExpectation | undefined): boolean {
  if (expected === undefined) return true;
  if (typeof expected === 'string') return messageOf(thrown).includes(expected);
  // A global or sticky RegExp keeps `lastIndex`, which `testPattern` resets: the same error matches the same way every time.
  if (expected instanceof RegExp) return testPattern(expected.source, expected.flags, messageOf(thrown));
  if (typeof expected === 'function') return isInstance('toThrow', thrown, expected);
  if (isAsymmetric(expected)) return expected.asymmetricMatch(thrown);
  return sameError(expected, hasMessage(thrown) ? thrown : { message: messageOf(thrown) });
}
