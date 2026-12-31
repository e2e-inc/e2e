import { isMark, isMemberDot, tokensOf, type Token } from '../internal/code-tokens.ts';
import type { Keyboard, Locator, Screen } from '../types.ts';
import { declaredNames, inserted, mentionedNames, parses, SPARE_NAME } from './code-syntax.ts';

export interface Statement {
  readonly code: string;
}

const JOINS_LINES = /^[([`/+\-*.,]/u;
const PROBE = ` const ${SPARE_NAME} = 0;`;

export function statementsOf(code: string): readonly Statement[] {
  const pieces = split(code);
  if (!pieces.every((piece) => parses(piece))) return [{ code }];
  return groups(pieces).map(([first, last]) => ({ code: pieces.slice(first, last + 1).join('') }));
}

function split(code: string): readonly string[] {
  const tokens = tokensOf(code);
  const ends = tokens.flatMap((token, index) => {
    const next = tokens[index + 1];
    return next?.parent === undefined && next?.opener === undefined && endsStatement(code, token, next) ? [token.end] : [];
  });
  return [0, ...ends].map((start, index) => code.slice(start, ends[index]));
}

function endsStatement(code: string, last: Token, next: Token | undefined): boolean {
  if (next === undefined || isMark(next, ';')) return false;
  const closed = isMark(last, ';') || isMark(last, '}');
  if (closed && parses(inserted(code, last.end, PROBE))) return true;
  return next.newLine && !JOINS_LINES.test(code.slice(next.start)) && parses(inserted(code, next.start, PROBE));
}

function groups(pieces: readonly string[]): readonly (readonly [first: number, last: number])[] {
  const names = pieces.map((piece) => ({ declared: declaredNames(piece), mentioned: mentionedNames(piece) }));
  const grouped: (readonly [number, number])[] = [];
  for (let first = 0; first < pieces.length;) {
    let last = first;
    for (let at = first; at <= last; at += 1) {
      const { mentioned } = names[at]!;
      const tied = names.findLastIndex(({ declared }) => [...declared].some((name) => mentioned.has(name)));
      last = returns(pieces[at]!) ? pieces.length - 1 : Math.max(last, tied);
    }
    grouped.push([first, last]);
    first = last + 1;
  }
  return grouped;
}

function returns(code: string): boolean {
  const tokens = tokensOf(code);
  return tokens.some((token, index) => token.kind === 'word' && token.value === 'return' && !isMemberDot(tokens[index - 1]) && leavesFunction(code, token));
}

function leavesFunction(code: string, { start }: Token): boolean {
  return !parses(`{\n${code}\n}`) || parses(`${SPARE_NAME}: {\n${inserted(code, start, `if (0) break ${SPARE_NAME}; else `)}\n}`);
}

const ACTING_MEMBERS: ReadonlySet<string> = new Set([
  'tap', 'click', 'doubleTap', 'dblclick', 'secondaryTap', 'longPress', 'hover', 'fill', 'clear', 'type', 'press', 'pressSequentially', 'check', 'uncheck',
  'selectOption', 'setInputFiles', 'dragTo', 'scrollIntoView', 'scrollTo', 'scrollUntilVisible', 'swipe', 'tapAt', 'doubleTapAt', 'navigate', 'back', 'dismiss',
  'resize', 'switchTab', 'closeTab',
] satisfies readonly (keyof Keyboard | keyof Locator | keyof Screen | 'dismiss' | 'resize' | 'switchTab' | 'closeTab')[]);

export function actsFrom(statements: readonly Statement[], from: number, mutates: (tool: string) => boolean): boolean {
  const helpers = new Set<string>();
  for (const [index, { code }] of statements.entries()) {
    if (!acts(tokensOf(code), helpers, mutates)) continue;
    if (index >= from) return true;
    for (const name of declaredNames(code)) helpers.add(name);
  }
  return false;
}

function acts(tokens: readonly Token[], helpers: ReadonlySet<string>, mutates: (tool: string) => boolean): boolean {
  return tokens.some(({ kind, value }, index) => {
    if (kind !== 'word') return false;
    if (isMemberDot(tokens[index - 1])) return ACTING_MEMBERS.has(value) && isMark(tokens[index + 1], '(');
    if (value === 'tools') return mutates(tokens[index + 2]?.value ?? '');
    return helpers.has(value) && isMark(tokens[index + 1], '(');
  });
}
