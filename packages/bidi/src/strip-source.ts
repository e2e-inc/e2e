/**
 * Removes comments and redundant whitespace from serialized JavaScript source
 * before sending it to the browser, while keeping newlines intact for ASI
 * safety and preserving string, template, and regular-expression literals.
 */

const REGEX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'else',
  'do',
  'of',
  'yield',
  'await',
]);

const CONDITION_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isLineTerminator(ch: string | undefined): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

/** Strips comments, blank lines, and indentation from a JavaScript source string. */
export function stripJsSource(source: string): string {
  const out: string[] = [];
  const length = source.length;
  let index = 0;
  let regexAllowed = true;
  let afterDot = false;
  let lastWord = '';
  // Tracks whether each open `(` is the condition header of `if`/`while`/`for`/`with`.
  const parenStack: boolean[] = [];
  // Tracks brace depth inside active `${ ... }` template interpolations.
  const templateBraceDepths: number[] = [];
  let pendingSpace = false;
  let atLineStart = true;

  const flushSpace = (nextChar: string): void => {
    if (!pendingSpace) return;
    pendingSpace = false;
    if (atLineStart || nextChar === '\n' || nextChar === '') return;
    out.push(' ');
  };

  const emitToken = (text: string): void => {
    flushSpace(text[0] ?? '');
    out.push(text);
    atLineStart = text.endsWith('\n');
    afterDot = false;
  };

  const emitNewline = (): void => {
    pendingSpace = false;
    if (out.length > 0 && !atLineStart) {
      out.push('\n');
      atLineStart = true;
    }
  };

  const scanTemplateChunk = (): void => {
    const start = index;
    while (index < length) {
      const ch = source[index]!;
      if (ch === '\\') {
        index += 2;
        continue;
      }
      if (ch === '`') {
        index += 1;
        out.push(source.slice(start, index));
        atLineStart = false;
        regexAllowed = false;
        afterDot = false;
        lastWord = '';
        return;
      }
      if (ch === '$' && source[index + 1] === '{') {
        index += 2;
        out.push(source.slice(start, index));
        atLineStart = false;
        templateBraceDepths.push(0);
        regexAllowed = true;
        afterDot = false;
        lastWord = '';
        return;
      }
      index += 1;
    }
    out.push(source.slice(start));
    atLineStart = false;
  };

  while (index < length) {
    const ch = source[index]!;
    const code = ch.charCodeAt(0);

    // Line breaks (including Unicode line terminators U+2028 and U+2029)
    if (isLineTerminator(ch)) {
      if (ch === '\r' && source[index + 1] === '\n') index += 2;
      else index += 1;
      emitNewline();
      continue;
    }

    // Horizontal whitespace
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      index += 1;
      while (index < length) {
        const next = source[index]!;
        if (next !== ' ' && next !== '\t' && next !== '\f' && next !== '\v') break;
        index += 1;
      }
      if (!atLineStart) pendingSpace = true;
      continue;
    }

    // Comments and regex / division
    if (ch === '/') {
      const next = source[index + 1];
      if (next === '/') {
        index += 2;
        while (index < length && !isLineTerminator(source[index])) index += 1;
        continue;
      }
      if (next === '*') {
        index += 2;
        let sawNewline = false;
        while (index < length && !(source[index] === '*' && source[index + 1] === '/')) {
          if (isLineTerminator(source[index])) sawNewline = true;
          index += 1;
        }
        index = Math.min(length, index + 2);
        if (sawNewline) emitNewline();
        else if (!atLineStart) pendingSpace = true;
        continue;
      }
      if (regexAllowed) {
        const start = index;
        index += 1;
        let inClass = false;
        while (index < length) {
          const cur = source[index]!;
          if (cur === '\\') {
            index += 2;
            continue;
          }
          if (cur === '[') inClass = true;
          else if (cur === ']') inClass = false;
          else if (cur === '/' && !inClass) {
            index += 1;
            while (index < length && isIdentPart(source.charCodeAt(index))) index += 1;
            break;
          }
          index += 1;
        }
        emitToken(source.slice(start, index));
        regexAllowed = false;
        lastWord = '';
        continue;
      }
      // Division or `/=`
      const start = index;
      index += next === '=' ? 2 : 1;
      emitToken(source.slice(start, index));
      regexAllowed = true;
      lastWord = '';
      continue;
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const start = index;
      const quote = ch;
      index += 1;
      while (index < length) {
        const cur = source[index]!;
        if (cur === '\\') {
          index += 2;
          continue;
        }
        if (cur === quote) {
          index += 1;
          break;
        }
        index += 1;
      }
      emitToken(source.slice(start, index));
      regexAllowed = false;
      lastWord = '';
      continue;
    }

    // Template literal start
    if (ch === '`') {
      flushSpace('`');
      out.push('`');
      index += 1;
      scanTemplateChunk();
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(code)) {
      const start = index;
      index += 1;
      while (index < length && isIdentPart(source.charCodeAt(index))) index += 1;
      const word = source.slice(start, index);
      const propertyName = afterDot;
      emitToken(word);
      regexAllowed = !propertyName && REGEX_KEYWORDS.has(word);
      lastWord = propertyName ? '' : word;
      continue;
    }

    // Numbers
    if (isDigit(code)) {
      const start = index;
      index += 1;
      while (index < length) {
        const c = source.charCodeAt(index);
        if (isIdentPart(c) || c === 46) {
          if ((c === 101 || c === 69) && (source[index + 1] === '+' || source[index + 1] === '-')) index += 2;
          else index += 1;
        } else break;
      }
      emitToken(source.slice(start, index));
      regexAllowed = false;
      lastWord = '';
      continue;
    }

    // Braces (handle nested `${ ... }` template interpolations)
    if (ch === '{') {
      if (templateBraceDepths.length > 0) templateBraceDepths[templateBraceDepths.length - 1]! += 1;
      index += 1;
      emitToken('{');
      regexAllowed = true;
      lastWord = '';
      continue;
    }
    if (ch === '}') {
      index += 1;
      if (templateBraceDepths.length > 0) {
        const depth = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (depth === 0) {
          templateBraceDepths.pop();
          flushSpace('}');
          out.push('}');
          scanTemplateChunk();
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
      }
      emitToken('}');
      regexAllowed = true;
      lastWord = '';
      continue;
    }

    // Parentheses
    if (ch === '(') {
      parenStack.push(CONDITION_KEYWORDS.has(lastWord));
      index += 1;
      emitToken('(');
      regexAllowed = true;
      lastWord = '';
      continue;
    }
    if (ch === ')') {
      const isCondition = parenStack.pop() ?? false;
      index += 1;
      emitToken(')');
      regexAllowed = isCondition;
      lastWord = '';
      continue;
    }

    // Brackets
    if (ch === '[') {
      index += 1;
      emitToken('[');
      regexAllowed = true;
      lastWord = '';
      continue;
    }
    if (ch === ']') {
      index += 1;
      emitToken(']');
      regexAllowed = false;
      lastWord = '';
      continue;
    }

    // `++` and `--` keep `regexAllowed = false` when postfix, though in practice
    // emitting them together avoids merging `+ +` across stripped comments.
    if ((ch === '+' || ch === '-') && source[index + 1] === ch) {
      index += 2;
      emitToken(ch + ch);
      regexAllowed = false;
      lastWord = '';
      continue;
    }

    // Spread/rest `...` vs property-access `.`
    if (ch === '.') {
      if (source[index + 1] === '.' && source[index + 2] === '.') {
        index += 3;
        emitToken('...');
        regexAllowed = true;
      } else {
        index += 1;
        emitToken('.');
        regexAllowed = false;
        afterDot = true;
      }
      lastWord = '';
      continue;
    }

    // All other single punctuators
    index += 1;
    emitToken(ch);
    regexAllowed = true;
    lastWord = '';
  }

  return out.join('').trimEnd();
}
