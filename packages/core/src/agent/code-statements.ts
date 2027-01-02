import { isMark, isMemberDot, tokensOf, type Token } from '../internal/code-tokens.ts';
import type { Keyboard, Locator, Screen } from '../types.ts';

export interface Statement {
  readonly code: string;
}

const CHECK = /^await (?:expect\(|screen\..*\.waitFor\()/su;
const SCREEN_NAVIGATION = /^await screen\s*\.navigate\(/u;

export function statementsOf(code: string): readonly Statement[] {
  const ends = tokensOf(code).filter((token) => token.parent === undefined && isMark(token, ';')).map(({ end }) => end);
  const pieces = [0, ...ends].map((start, index) => code.slice(start, ends[index])).filter((piece) => piece.trim() !== '');
  return pieces.every(awaits) ? pieces.map((piece) => ({ code: piece })) : [{ code }];
}

function awaits(code: string): boolean {
  const [first] = tokensOf(code);
  return first?.kind === 'word' && first.value === 'await';
}

export function isCheck(code: string): boolean {
  return CHECK.test(code.trim());
}

const RUNS_MORE: ReadonlySet<string> = new Set(['await', 'services', 'tools']);

export function outcomeChecks(statements: readonly Statement[]): readonly string[] {
  return statements.slice(statements.findLastIndex(({ code }) => !isCheck(code) || !onlyLooks(code)) + 1).map(({ code }) => code.trim());
}

function onlyLooks(code: string): boolean {
  const [, ...rest] = tokensOf(code);
  return !rest.some((token, index) => (token.kind === 'word' && RUNS_MORE.has(token.value)) || (token.parent === undefined && isMark(token, ';') && index < rest.length - 1));
}

export function startsOnScreen(codes: readonly string[]): boolean {
  const first = codes.map((code) => code.trim()).find((code) => !code.startsWith('await tools'));
  return first !== undefined && !SCREEN_NAVIGATION.test(first);
}

const ACTING_MEMBERS: ReadonlySet<string> = new Set([
  'tap', 'click', 'doubleTap', 'dblclick', 'secondaryTap', 'longPress', 'hover', 'fill', 'clear', 'type', 'press', 'pressSequentially', 'check', 'uncheck',
  'selectOption', 'setInputFiles', 'dragTo', 'scrollIntoView', 'scrollTo', 'scrollUntilVisible', 'swipe', 'tapAt', 'doubleTapAt', 'navigate', 'back', 'dismiss',
  'resize', 'switchTab', 'closeTab',
] satisfies readonly (keyof Keyboard | keyof Locator | keyof Screen | 'dismiss' | 'resize' | 'switchTab' | 'closeTab')[]);

export function actsFrom(statements: readonly Statement[], from: number, mutates: (tool: string) => boolean): boolean {
  return statements.slice(from).some(({ code }) => acts(tokensOf(code), mutates));
}

function acts(tokens: readonly Token[], mutates: (tool: string) => boolean): boolean {
  return tokens.some(({ kind, value }, index) => {
    if (kind !== 'word') return false;
    if (isMemberDot(tokens[index - 1])) return ACTING_MEMBERS.has(value) && isMark(tokens[index + 1], '(');
    return value === 'tools' && mutates(tokens[index + 2]?.value ?? '');
  });
}
