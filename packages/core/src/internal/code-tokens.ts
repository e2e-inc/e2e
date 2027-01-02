const TOKEN = /(?<space>\s+)|(?<comment>(?:\/\/|<!--)[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\/)|(?<text>'(?:\\(?:\r\n|[\s\S])|[^'\\\n\r])*'|"(?:\\(?:\r\n|[\s\S])|[^"\\\n\r])*")|(?<number>(?<![\p{ID_Continue}$])\d[\w.]*)|(?<word>[\p{ID_Start}$_][\p{ID_Continue}$]*)|\.{3}|=>|[=!]==?|(?:\*\*|<<|>>>?|&&|\|\||\?\?)=?|\?\.(?!\d)|\+\+|--|[-+*/%&|^<>]=|[\s\S]/uy;
const TEMPLATE_TEXT = /(?:\\[\s\S]|(?!\$\{)[^`\\])*/uy;
const REGEX_TEXT = /\/(?:\\.|\[(?:\\.|[^\]\\\n\r\u2028\u2029])*\]|[^/\\[\n\r\u2028\u2029])+\//uy;
const CLOSING_COMMENT = /-->[^\n\r\u2028\u2029]*/uy;
const LINE_BREAK = /[\n\r\u2028\u2029]/u;
const BEFORE_OPERAND = /^(?:await|case|delete|do|else|in|instanceof|new|of|return|throw|typeof|void|yield)$/u;
const TAKES_CONDITION = /^(?:for|if|while|with)$/u;
const BEFORE_BLOCK = /^(?:[;{})]|=>|do|else|finally|try)$/u;

const ESCAPE = /\\(?:u\{(?<point>[\da-f]+)\}|u(?<unit>[\da-f]{4})|x(?<byte>[\da-f]{2})|(?<char>\r\n|[\s\S]))/giu;
const ESCAPED_CHARS: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '', '\r': '', '\r\n': '', '\u2028': '', '\u2029': '' };
const MAX_CODE_POINT = 0x10_ff_ff;

export function unescaped(text: string): string {
  return text.replace(ESCAPE, (raw: string, ...found: unknown[]) => {
    const { point, unit, byte, char } = found.at(-1) as Readonly<Record<string, string | undefined>>;
    if (char !== undefined) return ESCAPED_CHARS[char] ?? char;
    const code = Number.parseInt(point ?? unit ?? byte ?? '', 16);
    return code > MAX_CODE_POINT ? raw : String.fromCodePoint(code);
  });
}

export interface Token {
  readonly kind: 'text' | 'number' | 'part' | 'regex' | 'word' | 'mark' | 'comment';
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly newLine: boolean;
  readonly parent: Token | undefined;
  readonly opener: Token | undefined;
}

interface Bracket {
  readonly token: Token;
  readonly takesCondition: boolean;
  readonly isBlock: boolean;
}

function tokensWithComments(code: string): readonly Token[] {
  const tokens: Token[] = [];
  const brackets: Bracket[] = [];
  let at = 0;
  let operandEnded = false;
  let newLine = false;
  let conditionNext = false;
  let previous: Token | undefined;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(code);
    at += match?.[0].length ?? 0;
    return match;
  };
  const push = (kind: Token['kind'], value: string, start: number, opener?: Token): Token => {
    const token = { kind, value, start, end: at, newLine, parent: brackets.at(-1)?.token, opener };
    tokens.push(token);
    if (kind !== 'comment') {
      newLine = false;
      previous = token;
    }
    return token;
  };
  const template = (start: number, opener?: Token): void => {
    const text = unescaped(take(TEMPLATE_TEXT)?.[0] ?? '');
    const interpolates = code.startsWith('${', at);
    at += interpolates ? 2 : 1;
    const token = push(opener === undefined && !interpolates ? 'text' : 'part', text, start, opener);
    if (interpolates) brackets.push({ token, takesCondition: false, isBlock: false });
    operandEnded = !interpolates;
  };
  const mark = (value: string, start: number): void => {
    const before = previous?.kind === 'mark' || previous?.kind === 'word' ? previous : undefined;
    const isBlock = value === '{' && (previous === undefined || (before !== undefined && (BEFORE_BLOCK.test(before.value) || (before.kind === 'word' && operandEnded))));
    const takesCondition = value === '(' && conditionNext;
    conditionNext = false;
    const closed = /^[)\]}]$/u.test(value) ? brackets.pop() : undefined;
    const token = push('mark', value, start, closed?.token);
    if (/^[([{]$/u.test(value)) brackets.push({ token, takesCondition, isBlock });
    if (closed !== undefined) operandEnded = !closed.takesCondition && !closed.isBlock;
    else if (value !== '++' && value !== '--') operandEnded = false;
  };
  while (at < code.length) {
    const start = at;
    const regex = code[at] === '/' && !/^[/*]$/u.test(code[at + 1] ?? '') && !operandEnded ? take(REGEX_TEXT) : null;
    if (regex !== null) {
      push('regex', unescaped(regex[0].slice(1, -1).replace(/^\^|\$$/gu, '')), start);
      operandEnded = true;
      continue;
    }
    if ((newLine || previous === undefined) && code.startsWith('-->', at)) {
      push('comment', take(CLOSING_COMMENT)?.[0] ?? '', start);
      continue;
    }
    const token = take(TOKEN);
    if (token === null) break;
    const [value] = token;
    const { space, comment, text, number, word } = token.groups ?? {};
    if (space !== undefined || comment !== undefined) {
      if (comment !== undefined) push('comment', comment, start);
      newLine ||= LINE_BREAK.test(value);
    } else if (value === '`') {
      template(start);
    } else if (value === '}' && brackets.at(-1)?.token.kind === 'part') {
      template(start, brackets.pop()?.token);
    } else if (text !== undefined || number !== undefined) {
      push(text === undefined ? 'number' : 'text', text === undefined ? value : unescaped(text.slice(1, -1)), start);
      operandEnded = true;
    } else if (word === undefined) {
      mark(value, start);
    } else {
      const isMember = isMemberDot(previous);
      push('word', word, start);
      conditionNext = !isMember && (TAKES_CONDITION.test(word) || (conditionNext && word === 'await'));
      operandEnded = isMember || !(BEFORE_OPERAND.test(word) || TAKES_CONDITION.test(word));
    }
  }
  return tokens;
}

export function isMark(token: Token | undefined, value: string): boolean {
  return token?.kind === 'mark' && token.value === value;
}

export function isMemberDot(token: Token | undefined): boolean {
  return isMark(token, '.') || isMark(token, '?.');
}

export function tokensOf(code: string): readonly Token[] {
  return tokensWithComments(code).filter(({ kind }) => kind !== 'comment');
}

const ENDS_AT_NEW_LINE = /^(?:async|break|continue|return|yield)$/u;
const NEEDS_SEMICOLON_AFTER = /^(?:accessor|async|break|continue|do|else|get|return|set|static|yield)$/u;
const CONTINUES_STATEMENT = /^(?:[([`/.]|\+\+?|--?)/u;

export function withoutLayout(code: string): string {
  const tokens = tokensWithComments(code);
  const inCode = tokens.filter(({ kind }) => kind !== 'comment');
  const trailing = new Set(inCode.filter((token, index) => isMark(token, ',') && !isMark(inCode[index - 1], ',') && !isMark(inCode[index - 1], '[') && isCloser(inCode[index + 1])));
  const optional = optionalSemicolons(code, inCode);
  let previous: Token | undefined;
  return JSON.stringify(tokens.filter((token) => !trailing.has(token) && !optional.has(token)).map((token) => {
    const { kind, value, start, end, newLine } = token;
    const raw = code.slice(start, end);
    if (kind === 'comment') return raw.replace(/\s+/gu, ' ').trimEnd();
    const endsStatement = newLine && (value === '++' || value === '--' ? endsOperand(previous) : previous?.kind === 'word' && ENDS_AT_NEW_LINE.test(previous.value));
    previous = token;
    const text = /^["']/u.test(raw) ? JSON.stringify(value) : raw;
    return endsStatement ? `\n${text}` : text;
  }));
}

function optionalSemicolons(code: string, tokens: readonly Token[]): ReadonlySet<Token> {
  const before = new Map(tokens.map((token, index) => [token, tokens[index - 1]]));
  const endsCondition = ({ opener }: Token): boolean => {
    const last = opener && before.get(opener);
    const word = last?.kind === 'word' && last.value === 'await' ? before.get(last) : last;
    return word?.kind === 'word' && TAKES_CONDITION.test(word.value) && !isMemberDot(before.get(word));
  };
  return new Set(tokens.filter((token, index) => {
    const previous = tokens[index - 1];
    const next = tokens[index + 1];
    if (!isMark(token, ';') || previous === undefined || isMark(token.parent, '(')) return false;
    if (previous.kind === 'word' ? NEEDS_SEMICOLON_AFTER.test(previous.value) : isMark(previous, ')') && endsCondition(previous)) return false;
    return next === undefined || !CONTINUES_STATEMENT.test(code.slice(next.start, next.end));
  }));
}

function isCloser(token: Token | undefined): boolean {
  return token?.kind === 'mark' && token.opener !== undefined;
}

function endsOperand(token: Token | undefined): boolean {
  return token !== undefined && (token.kind !== 'mark' || token.value === ')' || token.value === ']');
}
