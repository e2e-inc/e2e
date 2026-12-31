import { isMark, isMemberDot, tokensOf, type Token } from '../internal/code-tokens.ts';

export const AsyncFunction = (async () => undefined).constructor as new (source: string) => unknown;

export const SPARE_NAME = '$e2e';

const DECLARES = /\b(?:class|const|function|let|var)\b/u;

export function syntaxProblem(code: string): string | undefined {
  try {
    Reflect.construct(AsyncFunction, [`'use strict';\n${code}`]);
    return undefined;
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    return cause.message;
  }
}

export function parses(code: string): boolean {
  return syntaxProblem(code) === undefined;
}

export function declares(code: string, name: string): boolean {
  return !parses(`${code}\n;let ${name};`);
}

function isPropertyName(tokens: readonly Token[], index: number): boolean {
  const previous = tokens[index - 1];
  return isMemberDot(previous) || (isMark(tokens[index + 1], ':') && (isMark(previous, '{') || isMark(previous, ',')));
}

export function mentionedNames(code: string): ReadonlySet<string> {
  const tokens = tokensOf(code);
  const words = new Set(tokens.filter(({ kind }, index) => kind === 'word' && !isPropertyName(tokens, index)).map(({ value }) => value));
  return new Set([...words].filter((word) => parses(`let ${word};`)));
}

export function declaredNames(code: string): ReadonlySet<string> {
  if (!DECLARES.test(code)) return new Set();
  return new Set([...mentionedNames(code)].filter((name) => declares(code, name)));
}

export function inserted(code: string, at: number, text: string): string {
  return code.slice(0, at) + text + code.slice(at);
}
