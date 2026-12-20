import type { JsonValue } from '@e2e-dev/core';
import { isSecret, TestError, validateJsonValue } from '@e2e-dev/core/engine';
import { message } from './support.ts';

export const KEEP_NAMES_HELPER = "const __name = ((define) => (target, value) => define(target, 'name', { value, configurable: true }))(({}).constructor.defineProperty);";

export function pageFunctionSource(fn: (...args: never[]) => unknown): string {
  const source = fn.toString().trim();
  // oxlint-disable-next-line typescript/no-implied-eval -- checks whether the function source parses without executing it
  const parse = (text: string) => new Function(`return (${text}\n);`);
  try {
    parse(source);
    return source;
  } catch {
    const ordinary = `function ${source}`;
    let expression: string;
    try {
      parse(ordinary);
      expression = ordinary;
    } catch (cause) {
      if (!/^async\b/.test(source)) {
        throw new TestError('EVALUATE_FAILED', 'page function cannot be serialized', { cause });
      }
      expression = `async function ${source.slice('async'.length)}`;
    }
    try {
      parse(expression);
      return expression;
    } catch (cause) {
      throw new TestError('EVALUATE_FAILED', 'page function cannot be serialized', { cause });
    }
  }
}

export function evaluateArgument(arg: unknown): JsonValue | undefined {
  const label = 'evaluate argument';
  const copies = new Map<object, unknown>();
  const leaf = (value: unknown): unknown => {
    validateJsonValue(value, label);
    return value;
  };
  const copy = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null || isSecret(value)) return leaf(value);
    if (copies.has(value)) return copies.get(value);
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      copies.set(value, items);
      for (let index = 0; index < value.length; index += 1) {
        const item: unknown = value[index];
        items.push(copy(item));
        if (item === undefined) break;
      }
      return items;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return leaf(value);
    const record: Record<string, unknown> = prototype === null ? (Object.create(null) as Record<string, unknown>) : {};
    copies.set(value, record);
    for (const key of Object.keys(value)) {
      Object.defineProperty(record, key, { value: copy((value as Record<string, unknown>)[key]), enumerable: true, writable: true, configurable: true });
    }
    return record;
  };
  const snapshot = copy(arg);
  validateJsonValue(snapshot, label);
  return snapshot as JsonValue | undefined;
}

type EvaluationReport =
  | { ok: true; value?: JsonValue }
  | { ok: false; message: string }
  | { ok: false; invalid: string };

export function pageValueEncoder(): (root: unknown) => string | undefined {
  const { getPrototypeOf, keys } = ({}).constructor as ObjectConstructor;
  const { isArray } = ([] as unknown[]).constructor as ArrayConstructor;
  const charCodeAt = ''.charCodeAt;
  const hex = '0123456789abcdef';
  const invalid = (reason: string): never => {
    // oxlint-disable-next-line typescript/only-throw-error -- the in-page encoder signals invalid values without relying on page globals
    throw { invalid: reason };
  };
  const quote = (text: string): string => {
    let out = '"';
    for (let i = 0; i < text.length; i++) {
      const code = charCodeAt.call(text, i);
      const escape = code === 34 || code === 92 || code < 32 || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff);
      out += escape ? `\\u${hex[code >> 12]}${hex[(code >> 8) & 15]}${hex[(code >> 4) & 15]}${hex[code & 15]}` : text[i];
    }
    return `${out}"`;
  };
  const ancestors: object[] = [];
  const encode = (value: unknown): string => {
    if (value === null) return 'null';
    switch (typeof value) {
      case 'string':
        return quote(value);
      case 'boolean':
        return value ? 'true' : 'false';
      case 'number':
        if (value !== value || value === Infinity || value === -Infinity) return invalid('contains a non-finite number');
        return `${value}`;
      case 'object':
        break;
      default:
        return invalid(`must be JSON-safe, found ${typeof value}`);
    }
    const array = isArray(value);
    const prototype: unknown = getPrototypeOf(value);
    if (!array && prototype !== null && getPrototypeOf(prototype) !== null) return invalid('must be JSON-safe');
    for (let i = 0; i < ancestors.length; i++) {
      if (ancestors[i] === value) return invalid('contains a cycle');
    }
    ancestors[ancestors.length] = value;
    let text = '';
    if (array) {
      for (let i = 0; i < value.length; i++) text += `${i === 0 ? '' : ','}${encode(value[i])}`;
      text = `[${text}]`;
    } else {
      const record = value as Record<string, unknown>;
      const names = keys(record);
      for (let i = 0; i < names.length; i++) text += `${i === 0 ? '' : ','}${quote(names[i]!)}:${encode(record[names[i]!])}`;
      text = `{${text}}`;
    }
    ancestors.length -= 1;
    return text;
  };
  return (root) => (root === undefined ? undefined : encode(root));
}

export function compileEvaluation(source: string, hasArgument: boolean): (arg: unknown) => Promise<string> {
  try {
    // oxlint-disable-next-line typescript/no-implied-eval -- makes the boundary self-contained for execution inside the page
    return new Function(`
      ${KEEP_NAMES_HELPER}
      return (async (encode, run) => {
        const report = (ok, key, text) => \`{"ok":\${ok}\${text === undefined ? '' : \`,"\${key}":\${text}\`}}\`;
        let value;
        try {
          value = await run();
        } catch (cause) {
          let message;
          try {
            message = typeof cause?.message === 'string' ? cause.message : \`\${cause}\`;
          } catch {
            message = 'Page evaluation threw an unprintable value';
          }
          return report(false, 'message', encode(message));
        }
        try {
          return report(true, 'value', encode(value));
        } catch (cause) {
          if (cause !== null && typeof cause === 'object' && typeof cause.invalid === 'string') {
            return report(false, 'invalid', encode(cause.invalid));
          }
          return '{"ok":false,"message":"evaluate result cannot be read"}';
        }
      })((${pageValueEncoder.toString()})(), async () => ((result) => typeof result === 'function' ? result(${hasArgument ? 'arguments[0]' : ''}) : result)((${source}\n)));
    `) as (arg: unknown) => Promise<string>;
  } catch (cause) {
    throw new TestError('EVALUATE_FAILED', message(cause), { cause });
  }
}

export function decodeEvaluation(text: string): JsonValue | undefined {
  let report: EvaluationReport;
  try {
    // oxlint-disable-next-line e2e/no-unchecked-json -- the text is what compileEvaluation's own boundary wrote
    report = JSON.parse(text) as EvaluationReport;
  } catch (cause) {
    throw new TestError('EVALUATE_FAILED', 'page evaluation returned an unreadable result', { cause });
  }
  if (report.ok) return report.value;
  if ('invalid' in report) throw new TestError('INVALID_ARGUMENT', `evaluate result ${report.invalid}`);
  throw new TestError('EVALUATE_FAILED', report.message);
}
