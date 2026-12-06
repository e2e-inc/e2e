/**
 * Where a curried registrar's test is declared. V8 and JavaScriptCore place
 * `test.each(rows)(title, fn)` at its second call, so a table that wraps
 * reads as its `])(` line. When both calls are one expression in the source,
 * the test takes the first call's position, the line `file:line` selects.
 */

import { readFileSync } from 'node:fs';
import type { SourceLocation } from '@e2e-dev/core/lib/internal/source';
import type { Expression } from 'oxc-parser';
import { oxc } from '../config/typescript.ts';

/**
 * `inner(...)(...)` in a file: where each call starts, ends, and takes its
 * first argument (its end when it has none), and the argument lists of the
 * calls `inner`'s callee is read from (`wrap(...)` in `wrap(...).bind(null)`).
 */
interface CurriedCall {
  readonly innerStart: number;
  readonly innerArguments: number;
  readonly innerEnd: number;
  readonly outerArguments: number;
  readonly calleeArguments: readonly (readonly [number, number])[];
}

/** A file's text and curried calls, parsed once per collection. */
interface ParsedFile {
  readonly lineStarts: readonly number[];
  readonly calls: readonly CurriedCall[];
}

/** Line breaks as ECMAScript counts them, which stack positions follow. */
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/g;

/** Curried calls of the files one collection reads, by path. */
export class CallSites {
  private readonly files = new Map<string, ParsedFile | undefined>();

  constructor(private readonly read: (file: string) => string = (file) => readFileSync(file, 'utf8')) {}

  /**
   * Whether `call` is the second call of the curried call that opened at
   * `opening`: one `CallExpression` whose callee is a call with `opening`
   * before its arguments (`each` in `test.each(rows)`), and `call` from that
   * callee's closing `)` (JavaScriptCore) up to the second call's first
   * argument (V8 places it at the `(`). A registrar passed through another
   * call, `wrap(test.runIf(x))(...)` or `wrap(test.runIf(x)).bind(null)(...)`,
   * opens inside a call's arguments and keeps its own position.
   */
  continues(opening: SourceLocation, call: SourceLocation): boolean {
    if (opening.file !== call.file) return false;
    const parsed = this.parsed(call.file);
    if (parsed === undefined) return false;
    const start = offsetOf(parsed.lineStarts, opening);
    const target = offsetOf(parsed.lineStarts, call);
    return parsed.calls.some(
      ({ innerStart, innerArguments, innerEnd, outerArguments, calleeArguments }) =>
        start >= innerStart &&
        start < innerArguments &&
        target >= innerEnd - 1 &&
        target < outerArguments &&
        !calleeArguments.some(([from, to]) => start >= from && start < to),
    );
  }

  private parsed(file: string): ParsedFile | undefined {
    if (this.files.has(file)) return this.files.get(file);
    let parsed: ParsedFile | undefined;
    try {
      parsed = parse(file, this.read(file));
    } catch {
      // An unreadable file, or oxc's native binding missing: the test keeps its own position.
      parsed = undefined;
    }
    this.files.set(file, parsed);
    return parsed;
  }
}

/**
 * The frames a curried registrar's test takes its source from: those of its
 * first call, `opened`, when the second call, `frames`, continues the same
 * expression from the same callers. A registrar kept and called later keeps
 * its own frames, and so does a call on the line it opened on.
 */
export function declarationFrames(
  opened: readonly SourceLocation[],
  frames: readonly SourceLocation[],
  sites: CallSites | undefined,
): readonly SourceLocation[] {
  const [opening, ...openingCallers] = opened;
  const [call, ...callers] = frames;
  if (opening === undefined || call === undefined || sites === undefined) return frames;
  if (opening.file === call.file && opening.line === call.line) return frames;
  if (!sameFrames(callers, openingCallers) || !sites.continues(opening, call)) return frames;
  return [opening, ...callers];
}

function sameFrames(left: readonly SourceLocation[], right: readonly SourceLocation[]): boolean {
  return left.length === right.length && left.every(({ file, line, column }, index) => {
    const other = right[index]!;
    return file === other.file && line === other.line && column === other.column;
  });
}

/** `undefined` when oxc reports a syntax error, since its tree may not match what ran. */
function parse(file: string, source: string): ParsedFile | undefined {
  // Stack columns do not count a byte order mark.
  const text = source.replace(/^\uFEFF/, '');
  const { program, errors } = oxc().parser.parseSync(file, text);
  if (errors.length > 0) return undefined;
  const calls: CurriedCall[] = [];
  const { Visitor } = oxc().parser;
  new Visitor({
    CallExpression(node) {
      let callee = node.callee;
      while (callee.type === 'ParenthesizedExpression') callee = callee.expression;
      if (callee.type !== 'CallExpression') return;
      calls.push({
        innerStart: callee.start,
        innerArguments: callee.arguments[0]?.start ?? callee.end,
        innerEnd: callee.end,
        outerArguments: node.arguments[0]?.start ?? node.end,
        calleeArguments: argumentLists(callee.callee),
      });
    },
  }).visit(program);
  const lineStarts = [0];
  for (const match of text.matchAll(LINE_BREAK)) lineStarts.push(match.index + match[0].length);
  return { lineStarts, calls };
}

/** The argument lists, from `(` to `)`, of the calls a callee's member chain is read from. */
function argumentLists(callee: Expression): [number, number][] {
  const lists: [number, number][] = [];
  let node = callee;
  for (;;) {
    if (node.type === 'ParenthesizedExpression') node = node.expression;
    else if (node.type === 'MemberExpression') node = node.object;
    else if (node.type === 'CallExpression') {
      lists.push([node.callee.end, node.end]);
      node = node.callee;
    } else return lists;
  }
}

/** The UTF-16 offset of a 1-based line and column, as oxc counts its spans; -1 past the last line. */
function offsetOf(lineStarts: readonly number[], { line, column }: SourceLocation): number {
  const start = lineStarts[line - 1];
  return start === undefined ? -1 : start + column - 1;
}
