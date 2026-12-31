import { Script } from 'node:vm';
import { tokensOf, unescaped } from '../internal/code-tokens.ts';
import { asEngineError, classifyError, codedMessage, isE2EError, TestError } from '../internal/errors.ts';
import { AsyncFunction, declares, inserted, SPARE_NAME, syntaxProblem } from './code-syntax.ts';

const SCOPE_NAMES = ['screen', 'app', 'context', 'services', 'expect', 'params', 'secrets', 'tools'] as const;
const FIXED_NAMES = [...SCOPE_NAMES, 'console', SPARE_NAME] as const;

export type CodeScope = Readonly<Record<(typeof SCOPE_NAMES)[number], unknown>>;
export type CodeFunction = (scope: CodeScope) => Promise<unknown>;

type Log = (values: readonly unknown[]) => void;
type Passed = (statements: number) => void;

const HEAD_LINES = 3;
const CODE_FRAME = /e2e-code:(\d+):\d+/u;
const SYNTAX_FILE = 'step-code';

function consoleFor(log: Log): object {
  const write = (...values: unknown[]): void => log(values);
  return { log: write, info: write, debug: write, warn: write, error: write };
}

function compiled(code: string): (...args: unknown[]) => Promise<unknown> {
  return Reflect.construct(AsyncFunction, [...FIXED_NAMES, `'use strict';\n${code}\n//# sourceURL=e2e-code`]) as (...args: unknown[]) => Promise<unknown>;
}

export function compileCode(code: string, log: Log, firstLine = 1): CodeFunction {
  const problem = syntaxProblem(code);
  if (problem !== undefined) throw new TestError('INVALID_ARGUMENT', `the code does not parse${syntaxLine(code, firstLine)}: ${problem}`);
  const shadowed = FIXED_NAMES.filter((name) => code.includes(name) && declares(code, name));
  if (shadowed.length > 0) throw new TestError('INVALID_ARGUMENT', `the code declares ${shadowed.join(', ')}, which every call already has in scope: use another name`);
  const run = compiled(code);
  return (scope) => run(...SCOPE_NAMES.map((name) => scope[name]), consoleFor(log));
}

export function compileStatements(statements: readonly string[], log: Log): (scope: CodeScope, passed: Passed) => Promise<unknown> {
  const run = compiled(statements.map((code, index) => (index === 0 ? code : inserted(code, tokensOf(code)[0]?.start ?? code.length, `${SPARE_NAME}(${String(index)}); `))).join(''));
  return (scope, passed) => run(...SCOPE_NAMES.map((name) => scope[name]), consoleFor(log), passed);
}

function syntaxLine(code: string, firstLine: number): string {
  try {
    Reflect.construct(Script, [`async () => { 'use strict';\n${code}\n}`, { filename: SYNTAX_FILE, lineOffset: firstLine - 2 }]);
    return '';
  } catch (cause) {
    const line = cause instanceof Error ? new RegExp(`^${SYNTAX_FILE}:(\\d+)`, 'u').exec(cause.stack ?? '')?.[1] : undefined;
    return line === undefined ? '' : ` at line ${line}`;
  }
}

export function describeCodeError(cause: unknown, firstLine = 1): string {
  if (isE2EError(cause) || asEngineError(cause) !== undefined) return codedMessage(isE2EError(cause) ? cause : classifyError(cause));
  if (!(cause instanceof Error)) return `threw ${typeof cause === 'string' ? cause : showValue(cause)}`;
  const line = Number(CODE_FRAME.exec(cause.stack ?? '')?.[1] ?? 0) - HEAD_LINES;
  return `${cause.name}: ${cause.message}${line > 0 ? ` (line ${String(line + firstLine - 1)})` : ''}`;
}

export function showValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const MIN_EMBEDDED_CHARS = 12;
const WORD_EDGE = /[\p{L}\p{N}]/u;

function embeds(literal: string, value: string): boolean {
  if (value.length >= MIN_EMBEDDED_CHARS) return literal.includes(value);
  if (!/\d/u.test(value)) return false;
  for (let at = literal.indexOf(value); at !== -1; at = literal.indexOf(value, at + 1)) {
    if (!WORD_EDGE.test(literal[at - 1] ?? '') && !WORD_EDGE.test(literal[at + value.length] ?? '')) return true;
  }
  return false;
}

export function codeContainsSecret(code: string, redact: (text: string) => string): boolean {
  if (redact(code) !== code) return true;
  const decoded = unescaped(code);
  if (redact(decoded) !== decoded) return true;
  return tokensOf(code).some(({ kind, value }) => kind !== 'word' && kind !== 'mark' && redact(value) !== value);
}

export function spellsAny(code: string, values: readonly string[], mode: 'strict' | 'substring' = 'strict'): boolean {
  const literals = tokensOf(code).filter(({ kind }) => kind !== 'word' && kind !== 'mark').map(({ value }) => value.toLowerCase());
  return values.map((value) => value.toLowerCase()).some((value) => literals.some((literal) =>
    literal.trim() === value.trim() || (mode === 'substring' ? literal.includes(value) : embeds(literal, value)),
  ));
}
