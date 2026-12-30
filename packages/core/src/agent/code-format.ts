import { isMark, tokensOf, type Token } from '../internal/code-tokens.ts';
import { edited, inserted, parses, type Edit } from './code-syntax.ts';

const PROBE = '`${0}`;';
const CONTINUES_BLOCK = /^(?:catch|else|finally|in|instanceof|of|while)$/u;
const INDENT = '  ';

export function formatCode(code: string): string {
  const source = dedented(code.replaceAll('\r\n', '\n').replace(/^(?:[ \t]*\n)+/u, '').trimEnd());
  const tokens = tokensOf(source);
  const blocks = new Set<Token>();
  const inline = new Set<Token>();
  for (const [index, token] of tokens.entries()) {
    const isInline = token.parent !== undefined && inline.has(token.parent);
    if (!isInline && isMark(token, '{') && parses(inserted(source, token.end, PROBE))) blocks.add(token);
    else if (isInline || token.kind === 'part' || (isMark(token, '{') && tokens[index + 1]?.newLine === false)) inline.add(token);
  }
  const breaks: Edit[] = [];
  const probes: Edit[] = [];
  const statementIndents = new Map<Token | undefined, string>();
  const openerIndents = new Map<Token, string>();
  let lineIndent = indentAt(source, 0);
  for (const [index, token] of tokens.entries()) {
    const previous = tokens[index - 1];
    if (token.newLine) lineIndent = indentAt(source, token.start);
    const indent = previous === undefined || token.newLine || token.opener === previous ? undefined : breakIndent(token, previous);
    if (previous !== undefined && indent !== undefined) {
      breaks.push({ start: previous.end, end: token.start, text: `\n${indent}${source.slice(previous.end, token.start).trimStart()}` });
      probes.push({ start: previous.end, end: token.start, text: token.opener === undefined ? PROBE : `;${PROBE}` });
      lineIndent = indent;
    }
    if (!statementIndents.has(token.parent)) statementIndents.set(token.parent, lineIndent);
    openerIndents.set(token, lineIndent);
  }
  if (breaks.length === 0) return source;
  const formatted = edited(source, breaks);
  return parses(edited(source, probes)) && parses(formatted) ? formatted : source;

  function breakIndent(token: Token, previous: Token): string | undefined {
    if (token.opener !== undefined && blocks.has(token.opener)) return openerIndents.get(token.opener);
    if (blocks.has(previous)) return lineIndent + INDENT;
    if (token.opener !== undefined || (token.parent !== undefined && !blocks.has(token.parent))) return undefined;
    const startsStatement = isMark(previous, ';')
      ? !isMark(token, ';') && !(token.kind === 'word' && token.value === 'else')
      : previous.opener !== undefined && blocks.has(previous.opener) && token.kind === 'word' && !CONTINUES_BLOCK.test(token.value);
    return startsStatement ? statementIndents.get(token.parent) : undefined;
  }
}

function indentAt(source: string, at: number): string {
  return /^[ \t]*/u.exec(source.slice(source.lastIndexOf('\n', at - 1) + 1))?.[0] ?? '';
}

function linesInCode(code: string): readonly number[] {
  const literals = tokensOf(code).filter(({ kind }) => kind === 'text' || kind === 'part');
  return [...code.matchAll(/^(?=.*\S)/gmu)].map(({ index }) => index).filter((at) => !literals.some(({ start, end }) => start < at && at < end));
}

function dedented(code: string): string {
  const starts = linesInCode(code);
  const common = Math.min(...starts.map((at) => indentAt(code, at + 1).length));
  return edited(code, starts.map((start) => ({ start, end: start + common, text: '' })));
}

export function indented(code: string): string {
  return edited(code, linesInCode(code).map((start) => ({ start, end: start, text: INDENT })));
}
