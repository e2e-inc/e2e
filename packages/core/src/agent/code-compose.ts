import { isMark, isMemberDot, tokensOf, type Token } from '../internal/code-tokens.ts';
import { formatCode, indented } from './code-format.ts';
import { assigns, declaredNames, declares, declaresLexically, edited, inserted, mentionedNames, parses, SPARE_NAME, type Edit } from './code-syntax.ts';

export interface CodeTurn {
  readonly code: string;
  readonly matters: boolean;
}

type Names = ReadonlySet<string>;

interface Unit {
  readonly code: string;
  readonly declared: Names;
  readonly mentioned: Names;
  readonly fromOutside: Names;
  readonly neededLater: Names;
}

const DECLARES_VARIABLES = /^(?:const|let|var)$/u;
const CONTINUES_LINE = /^(?:in|instanceof|of)$/u;
export const JOINS_LINES = /^[([`/+\-*.,]/u;
const RUNS_CODE = /^(?:await|delete|new)$/u;
const NO_NAMES: Names = new Set();

export function composeCode(turns: readonly CodeTurn[]): string | undefined {
  const [only, ...others] = neededTurns(turns);
  if (only === undefined) return undefined;
  if (others.length === 0) return formatCode(only);
  const codes = [only, ...others].map(formatCode);
  const swallowsErrors = codes.some((code) => hasWord(tokensOf(code), 'catch'));
  const units: Unit[] = [];
  let neededLater: Names = NO_NAMES;
  for (const [index, code] of [...codes.entries()].toReversed()) {
    const flat = index === codes.length - 1 ? code : withoutReturns(code, neededLater, units);
    if (flat === undefined) return undefined;
    if (flat === '') continue;
    const unit = unitOf(flat, neededLater, swallowsErrors);
    units.unshift(unit);
    neededLater = union(without(neededLater, unit.declared), without(unit.mentioned, unit.declared));
  }
  const contained = withoutLeaks(units);
  const whole = contained === undefined ? undefined : laidOut(contained);
  return whole !== undefined && parses(whole) ? whole : undefined;
}

function neededTurns(turns: readonly CodeTurn[]): readonly string[] {
  const throwing = new Set<string>();
  const read = turns.map(({ code, matters }) => {
    const declared = declaredNames(code);
    const throws = canThrow(code, throwing);
    if (throws) for (const name of declared) throwing.add(name);
    return { code, matters: matters || throws, declared, mentioned: mentionedNames(code) };
  });
  const needed: string[] = [];
  let live: Names = NO_NAMES;
  for (const [index, { code, matters, declared, mentioned }] of [...read.entries()].toReversed()) {
    const carried = read.slice(0, index).reduce((names, turn) => union(names, turn.declared), NO_NAMES);
    if (!matters && !overlap(declared, live) && !(overlap(mentioned, carried) && overlap(live, carried))) continue;
    needed.unshift(code);
    live = union(without(live, declared), without(mentioned, declared));
  }
  return needed;
}

function canThrow(code: string, throwing: Names): boolean {
  const tokens = tokensOf(code);
  return tokens.some(({ kind, value }, index) =>
    kind === 'word' && !isMemberDot(tokens[index - 1]) && (value === 'throw' || (throwing.has(value) && isMark(tokens[index + 1], '('))));
}

function unitOf(code: string, neededLater: Names, swallowsErrors: boolean): Unit {
  const mentioned = mentionedNames(code);
  return { code, declared: declaredNames(code), mentioned, fromOutside: swallowsErrors ? mentioned : outsideNames(code, mentioned), neededLater };
}

function outsideNames(code: string, mentioned: Names): Names {
  const tokens = tokensOf(code);
  const asked = new Set(tokens.flatMap(({ kind, value }, index) => (kind === 'word' && value === 'typeof' ? [tokens.slice(index + 1).find((token) => !isMark(token, '('))?.value] : [])));
  return new Set([...mentioned].filter((name) => name in globalThis || asked.has(name)));
}

function hasWord(tokens: readonly Token[], word: string): boolean {
  return tokens.some(({ kind, value }) => kind === 'word' && value === word);
}

function laidOut(units: readonly Unit[], outside: Names = NO_NAMES): string {
  const parts: string[] = [];
  let declared: Names = NO_NAMES;
  let early: Names = NO_NAMES;
  for (const [index, unit] of units.entries()) {
    const needed = overlap(unit.declared, unit.neededLater);
    const clashes = overlap(unit.declared, declared) || overlap(unit.declared, early);
    if (clashes && needed) {
      parts.push(inBlock(laidOut(units.slice(index), union(outside, declared))));
      break;
    }
    if (clashes || (!needed && units.slice(index + 1).some((later) => overlap(unit.declared, later.declared)))) {
      parts.push(inBlock(unit.code));
    } else {
      parts.push(unit.code);
      declared = union(declared, unit.declared);
    }
    early = union(early, new Set([...unit.mentioned].filter((name) => unit.fromOutside.has(name) || outside.has(name))));
  }
  return parts.map((part, index) => ended(part, parts[index + 1])).join('\n');
}

function withoutLeaks(units: readonly Unit[]): readonly Unit[] | undefined {
  const contained: Unit[] = [];
  for (const [index, unit] of units.entries()) {
    const others = [...contained, ...units.slice(index + 1)];
    const taken = others.reduce((names, other) => union(names, union(other.declared, other.fromOutside)), NO_NAMES);
    const leaks = [...unit.declared].filter((name) => declares(`{\n${unit.code}\n}`, name));
    const next = leaks.some((name) => taken.has(name)) ? contain(unit, leaks) : unit;
    if (next === undefined) return undefined;
    contained.push(next);
  }
  return contained;
}

function contain(unit: Unit, leaks: readonly string[]): Unit | undefined {
  const tokens = tokensOf(unit.code);
  const variables = tokens.filter((token) => token.kind === 'word' && token.value === 'var' && token.parent === undefined);
  const code = edited(unit.code, variables.map(({ start, end }) => ({ start, end, text: 'let' })));
  const callsAhead = tokens.some((token) => token.parent === undefined && token.kind === 'word' && token.value === 'function');
  if (!callsAhead && leaks.every((name) => startsAsVariable(tokens, name)) && parses(code) && !leaks.some((name) => declares(`{\n${code}\n}`, name))) return { ...unit, code };
  return overlap(unit.declared, unit.neededLater) ? undefined : { ...unit, code: inFunction(unit.code), declared: NO_NAMES };
}

function startsAsVariable(tokens: readonly Token[], name: string): boolean {
  const isName = ({ kind, value }: Token): boolean => kind === 'word' && value === name;
  const at = tokens.findIndex(isName);
  const isTop = (token: Token): boolean => token.parent === undefined;
  const start = tokens.slice(0, at).findLastIndex((token) => isTop(token) && (isMark(token, ';') || token.newLine || (token.kind === 'word' && token.value === 'var')));
  const end = tokens.findIndex((token, index) => index > at && isTop(token) && isMark(token, ';'));
  const isTarget = (tokens[at - 1]?.parent === undefined && isMark(tokens[at - 1], ',')) || !tokens.slice(start, at).some((token) => isTop(token) && isMark(token, '='));
  return tokens[start]?.value === 'var' && isTarget && !tokens[at]?.newLine && !tokens.slice(at + 1, end === -1 ? undefined : end).some(isName);
}

function inBlock(code: string): string {
  return `{\n${indented(code)}\n}`;
}

function inFunction(code: string): string {
  return `await (async () => {\n${indented(code)}\n})();`;
}

function ended(code: string, next: string | undefined): string {
  const last = tokensOf(code).at(-1);
  if (next === undefined || last === undefined || isMark(last, ';')) return code;
  const following = tokensOf(next)[0];
  const joins = following !== undefined && JOINS_LINES.test(next.slice(following.start));
  return isMark(last, '}') && !joins ? code : inserted(code, last.end, ';');
}

function withoutReturns(code: string, neededLater: Names, later: readonly Unit[]): string | undefined {
  const tokens = tokensOf(code);
  const returns = tokens.filter((token, index) => token.kind === 'word' && token.value === 'return' && !isMemberDot(tokens[index - 1]) && leavesTurn(code, token));
  const [first] = returns;
  if (first === undefined) return code;
  const last = returns.length === 1 ? withoutLastReturn(code, tokens, first) : undefined;
  if (last !== undefined) return last;
  const declared = [...declaredNames(code)];
  const needed = declared.filter((name) => neededLater.has(name));
  if (needed.length === 0) return inFunction(code);
  if (needed.some((name) => isUnsafeAsLet(code, tokens, first, name, later))) return undefined;
  const body = assigning(code);
  if (!parses(body) || needed.some((name) => declares(body, name))) return undefined;
  const outer = declared.filter((name) => !declares(body, name));
  return `let ${outer.join(', ')};\n${inFunction(body)}`;
}

function isUnsafeAsLet(code: string, tokens: readonly Token[], firstReturn: Token, name: string, later: readonly Unit[]): boolean {
  if (!declaresLexically(code, name)) return false;
  const leaving = tokens.findLast((token) => token.start <= firstReturn.start && startsStatement(code, token));
  if (!declares(code.slice(0, leaving?.start ?? 0), name)) return true;
  const constants = tokens.filter(({ kind, value, parent }, index) => kind === 'word' && value === 'const' && parent === undefined && !isMemberDot(tokens[index - 1]));
  if (declaresLexically(edited(code, constants.map(({ start, end }) => ({ start, end, text: 'var' }))), name)) return false;
  const redeclared = later.findIndex(({ declared }) => declared.has(name));
  const readers = later.slice(0, redeclared === -1 ? undefined : redeclared);
  return [code, ...readers.map((unit) => unit.code)].some((each) => assigns(each, name));
}

export function leavesTurn(code: string, { start }: Token): boolean {
  return !parses(`{\n${code}\n}`) || parses(`${SPARE_NAME}: {\n${inserted(code, start, `if (0) break ${SPARE_NAME}; else `)}\n}`);
}

function startsStatement(code: string, { start, parent }: Token): boolean {
  return parent === undefined && parses(inserted(code, start, `const ${SPARE_NAME} = 0; `));
}

function withoutLastReturn(code: string, tokens: readonly Token[], token: Token): string | undefined {
  if (!startsStatement(code, token)) return undefined;
  const after = tokens.slice(tokens.indexOf(token) + 1);
  const value = isMark(after.at(-1), ';') ? after.slice(0, -1) : after;
  const [first] = value;
  const last = value.at(-1);
  if (first === undefined || last === undefined) return edited(code, [{ start: token.start, end: after.at(-1)?.end ?? token.end, text: '' }]).trimEnd();
  const text = code.slice(first.start, last.end);
  if (first.newLine || !parses(`(${text}\n);`)) return undefined;
  const statement = isInert(value) || isAwaited(code, value) ? '' : `${awaited(value, text)};`;
  return edited(code, [{ start: token.start, end: after.at(-1)?.end ?? last.end, text: statement }]).trimEnd();
}

function isInert(value: readonly Token[]): boolean {
  const [first] = value;
  return (isMark(first, '{') || first?.kind === 'text' || first?.kind === 'number')
    && value.every(({ kind, value: text }) => kind === 'text' || kind === 'number' || (kind === 'word' && !RUNS_CODE.test(text)) || (kind === 'mark' && /^[{},:]$/u.test(text)));
}

function isAwaited(code: string, value: readonly Token[]): boolean {
  if (value.length !== 1 || value[0]?.kind !== 'word') return false;
  const tokens = tokensOf(code);
  const start = tokens.findIndex((token, index) => token.parent === undefined && token.kind === 'word' && token.value === 'const' && tokens[index + 1]?.value === value[0]!.value);
  if (start === -1 || !isMark(tokens[start + 2], '=') || tokens[start + 3]?.value !== 'await') return false;
  const rest = tokens.slice(start + 3);
  const end = rest.findIndex((token) => token.parent === undefined && isMark(token, ';'));
  return end !== -1 && isChain(rest.slice(0, end));
}

function isChain(value: readonly Token[]): boolean {
  const [start, ...links] = value[0]?.kind === 'word' && value[0].value === 'await' ? value.slice(1) : value;
  return start?.kind === 'word' && links.every((token, index) =>
    token.parent !== start.parent || token.opener !== undefined || isMemberDot(token) || isMark(token, '(') || isMark(token, '[') || isMemberDot(links[index - 1]));
}

function awaited(value: readonly Token[], text: string): string {
  if (!isChain(value)) return `await (${text})`;
  return value[0]?.value === 'await' ? text : `await ${text}`;
}

function assigning(code: string): string {
  const tokens = tokensOf(code);
  const edits: Edit[] = [];
  const hoisted: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'word' || token.parent !== undefined || isMemberDot(tokens[index - 1])) continue;
    const target = tokens[index + 1];
    if (target === undefined) continue;
    const separate = (before: Token | undefined): void => {
      if (before !== undefined && !isMark(before, ';')) edits.push({ start: before.end, end: before.end, text: ';' });
    };
    if (DECLARES_VARIABLES.test(token.value)) {
      if (!startsStatement(code, token)) continue;
      separate(tokens[index - 1]);
      const bare = bareNamesEnd(tokens, index + 1);
      if (bare !== undefined) {
        edits.push({ start: token.start, end: bare, text: '' });
        continue;
      }
      edits.push({ start: token.start, end: target.start, text: isMark(target, '{') ? '(' : '' });
      const end = isMark(target, '{') ? patternEnd(code, tokens.slice(index + 1)) : undefined;
      if (end !== undefined) edits.push({ start: end, end, text: ')' });
    } else if ((token.value === 'function' || token.value === 'class') && startsStatement(code, asyncOf(tokens, index))) {
      const keyword = asyncOf(tokens, index);
      const from = keyword.start;
      separate(tokens[tokens.indexOf(keyword) - 1]);
      const name = tokens.slice(index + 1).find(({ kind }) => kind === 'word')?.value ?? '';
      const opener = tokens.slice(index).find((open) => open.parent === undefined && isMark(open, '{'));
      const closer = tokens.findIndex((close) => opener !== undefined && close.opener === opener);
      const end = tokens[closer]?.end ?? token.end;
      const text = `${name} = ${code.slice(from, end)};`;
      if (token.value === 'function') {
        hoisted.push(text);
        edits.push({ start: from, end: tokens[closer + 1]?.start ?? code.length, text: '' });
      } else {
        edits.push({ start: from, end, text });
      }
    }
  }
  return formatCode([...hoisted, edited(code, edits)].join('\n'));
}

function bareNamesEnd(tokens: readonly Token[], first: number): number | undefined {
  let last = first;
  while (isMark(tokens[last + 1], ',') && tokens[last + 2]?.kind === 'word') last += 2;
  const next = tokens[last + 1];
  if (tokens[first]?.kind !== 'word' || isMark(next, '=') || isMark(next, ',')) return undefined;
  return isMark(next, ';') ? next?.end : tokens[last]?.end;
}

function asyncOf(tokens: readonly Token[], index: number): Token {
  const before = tokens[index - 1];
  return before?.kind === 'word' && before.value === 'async' ? before : tokens[index]!;
}

function patternEnd(code: string, tokens: readonly Token[]): number | undefined {
  const [first] = tokens;
  for (const [index, token] of tokens.entries()) {
    const next = tokens[index + 1];
    if (first === undefined || token.parent !== undefined) continue;
    const stops = next === undefined || isMark(next, ';') || (next.newLine && next.kind !== 'mark' && next.kind !== 'part' && !(next.kind === 'word' && CONTINUES_LINE.test(next.value)));
    if (stops && parses(`(${code.slice(first.start, token.end)});`)) return token.end;
  }
  return undefined;
}

function union(one: Names, other: Names): Names {
  return new Set([...one, ...other]);
}

function without(names: Names, removed: Names): Names {
  return new Set([...names].filter((name) => !removed.has(name)));
}

function overlap(one: Names, other: Names): boolean {
  return [...one].some((name) => other.has(name));
}
