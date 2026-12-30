import { Script } from 'node:vm';
import { tokensOf, unescaped, type Token } from '../internal/code-tokens.ts';
import { asEngineError, classifyError, codedMessage, isE2EError, TestError } from '../internal/errors.ts';
import { holdState } from './carried-state.ts';
import { declaredNames, declares, syntaxProblem } from './code-syntax.ts';

const SCOPE_NAMES = ['screen', 'app', 'context', 'services', 'expect', 'params', 'secrets', 'tools'] as const;
const FIXED_NAMES = [...SCOPE_NAMES, 'console'] as const;

export type CodeScope = Readonly<Record<(typeof SCOPE_NAMES)[number], unknown>>;
export type CodeFunction = (scope: CodeScope) => Promise<unknown>;

type Log = (values: readonly unknown[]) => void;
type Evaluate = (source: string) => unknown;
type Compiled = (...args: unknown[]) => Promise<unknown>;

const evaluateGlobally = Reflect.construct(Function, ['return eval(arguments[0]);']) as Evaluate;

const HEAD_LINES = 3;
const CODE_FRAME = /e2e-code-(\d+):(\d+):\d+/gu;
const SYNTAX_FILE = 'step-code';

function consoleFor(log: Log): object {
  const write = (...values: unknown[]): void => log(values);
  return { log: write, info: write, debug: write, warn: write, error: write };
}

function compileIn(evaluate: Evaluate, code: string, output: object, firstLine: number, depth: number, opened: (inside: Evaluate) => void): CodeFunction {
  const problem = syntaxProblem(code);
  if (problem !== undefined) throw new TestError('INVALID_ARGUMENT', `the code does not parse${syntaxLine(code, firstLine)}: ${problem}`);
  const shadowed = FIXED_NAMES.filter((name) => code.includes(name) && declares(code, name));
  if (shadowed.length > 0) throw new TestError('INVALID_ARGUMENT', `the code declares ${shadowed.join(', ')}, which every call already has in scope: use another name`);
  const compiled = evaluate(`\n\n(async function (${FIXED_NAMES.join(', ')}) { 'use strict'; arguments[${String(FIXED_NAMES.length)}](function () { return eval(arguments[0]); });\n${code}\n})\n//# sourceURL=e2e-code-${String(depth)}`) as Compiled;
  return (scope) => compiled(...SCOPE_NAMES.map((name) => scope[name]), output, opened);
}

export function compileCode(code: string, log: Log, firstLine = 1): CodeFunction {
  return compileIn(evaluateGlobally, code, consoleFor(log), firstLine, 1, () => undefined);
}

interface Variable {
  readonly get: () => unknown;
  readonly set: (value: unknown) => void;
}

export interface Turn {
  readonly run: CodeFunction;
  readonly keep: () => void;
  readonly undo: (canRestore: boolean) => boolean;
}

export class TurnScope {
  private evaluate = evaluateGlobally;
  private depth = 0;
  private log: Log = () => undefined;
  private readonly output = consoleFor((values) => this.log(values));
  private readonly variables: Variable[] = [];
  private readonly declared = new Set<string>();

  get names(): readonly string[] {
    return [...this.declared];
  }

  compile(code: string, log: Log): Turn {
    let inside: Evaluate | undefined;
    const run = compileIn(this.evaluate, code, this.output, 1, this.depth + 1, (opened) => {
      inside = opened;
    });
    const before = this.variables.map((variable) => ({ variable, value: variable.get() }));
    const carried = holdState(before.map(({ value }) => value));
    return {
      run: (scope) => {
        this.log = log;
        return run(scope);
      },
      keep: () => {
        if (inside === undefined) return;
        this.evaluate = inside;
        this.depth += 1;
        for (const name of declaredNames(code)) {
          const variable = inside(`({ get: () => ${name}, set: function () { ${name} = arguments[0]; } })`) as Variable;
          if (!isInitialized(variable)) continue;
          this.variables.push(variable);
          this.declared.add(name);
        }
      },
      undo: (canRestore) => {
        for (const { variable, value } of before) {
          if (!Object.is(variable.get(), value)) variable.set(value);
        }
        return !carried.changed || (canRestore && carried.restore());
      },
    };
  }
}

function isInitialized({ get }: Variable): boolean {
  try {
    get();
    return true;
  } catch {
    return false;
  }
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
  const frames = [...(cause.stack ?? '').matchAll(CODE_FRAME)].map(([, depth, line]) => ({ depth: Number(depth), line: Number(line) }));
  const latest = Math.max(...frames.map(({ depth }) => depth));
  const line = (frames.find(({ depth }) => depth === latest)?.line ?? 0) - HEAD_LINES;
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
  const literals = tokensOf(code).filter(({ kind }) => kind !== 'word' && kind !== 'mark').map(({ value }) => value);
  return values.some((value) => literals.some((literal) =>
    literal.trim() === value.trim() || (mode === 'substring' ? literal.includes(value) : embeds(literal, value)),
  ));
}

interface Bracket {
  readonly opens: string;
  readonly isResult: boolean;
  readonly body?: { returns: number; readonly constants: unknown[] };
  definesFunction: boolean;
  choices: number;
}

const CONSTANT_WORDS: ReadonlyMap<string, unknown> = new Map<string, unknown>([['true', true], ['false', false], ['null', null]]);
const ENDS_VALUE = /^[;,)\]}]$/u;

function constantOf({ kind, value }: Token): { readonly value: unknown } | undefined {
  if (kind === 'text') return { value };
  if (kind === 'number') return { value: Number(value.replaceAll('_', '')) };
  return kind === 'word' && CONSTANT_WORDS.has(value) ? { value: CONSTANT_WORDS.get(value) } : undefined;
}

function signedNumber(token: Token, next: Token | undefined): number | undefined {
  if (token.kind !== 'mark' || (token.value !== '-' && token.value !== '+')) return undefined;
  return next?.kind === 'number' ? Number(`${token.value}${next.value.replaceAll('_', '')}`) : undefined;
}

function emptyContainer(token: Token, next: Token | undefined): unknown[] | Record<string, never> | undefined {
  if (token.kind !== 'mark') return undefined;
  if (token.value === '[' && next?.value === ']') return [];
  return token.value === '{' && next?.value === '}' ? {} : undefined;
}

function endsValue(after: Token | undefined): boolean {
  return after === undefined || after.newLine || (after.kind === 'mark' && ENDS_VALUE.test(after.value));
}

export function constantResults(code: string): readonly unknown[] {
  const tokens = tokensOf(code);
  const results: unknown[] = [];
  const bracket = (opens: string, isResult: boolean, body?: Bracket['body']): Bracket => ({ opens, isResult, ...(body === undefined ? {} : { body }), definesFunction: false, choices: 0 });
  const whole = { returns: 0, constants: [] as unknown[] };
  const open: Bracket[] = [bracket('', false, whole)];
  const bodyAround = (): NonNullable<Bracket['body']> => open.findLast(({ body }) => body !== undefined)?.body ?? whole;
  const settle = ({ body }: Bracket): void => {
    if (body !== undefined && body.returns < 2) results.push(...body.constants);
  };
  let startsResult = false;
  for (const [index, token] of tokens.entries()) {
    const around = open.at(-1) ?? bracket('', false);
    const starts: boolean = startsResult;
    startsResult = false;
    const { kind, value } = token;
    const constant = starts ? constantOf(token) : undefined;
    const next = tokens[index + 1];
    const signed = starts ? signedNumber(token, next) : undefined;
    const empty = starts ? emptyContainer(token, next) : undefined;
    if (constant !== undefined) {
      if (endsValue(next)) bodyAround().constants.push(constant.value);
    } else if (signed !== undefined) {
      if (endsValue(tokens[index + 2])) bodyAround().constants.push(signed);
    } else if (empty !== undefined && endsValue(tokens[index + 2])) {
      bodyAround().constants.push(empty);
      open.push(bracket(value, false));
    } else if (kind === 'word') {
      if (value === 'return') bodyAround().returns += 1;
      if (value === 'function') around.definesFunction = true;
      startsResult = value === 'return';
    } else if (kind !== 'mark') {
      continue;
    } else if (value === '=>') {
      startsResult = next?.value !== '{';
    } else if (value === '{' && (around.definesFunction || tokens[index - 1]?.value === '=>')) {
      around.definesFunction = false;
      open.push(bracket(value, false, { returns: 0, constants: [] }));
    } else if (/^[{[(]$/u.test(value)) {
      open.push(bracket(value, starts));
      startsResult = starts && value !== '{';
    } else if (/^[}\])]$/u.test(value)) {
      if (open.length > 1) settle(open.pop()!);
    } else if (value === '?') {
      around.choices += 1;
    } else if (value === ':' && around.choices > 0) {
      around.choices -= 1;
    } else if (value === ':' || value === ',') {
      startsResult = around.isResult && (around.opens === '{') === (value === ':');
    }
  }
  for (const each of open) settle(each);
  return results;
}
