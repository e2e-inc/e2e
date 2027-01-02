import { isReadonlyArray } from '../internal/objects.ts';
import type { JsonValue, Secret } from '../types.ts';
import { spellsAny } from './code-source.ts';

const WORD_CHAR = /(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}])[\p{L}\p{N}]/u;

export interface ParamTemplate {
  readonly pointer: string;
  readonly value: string;
}

type Params = Readonly<Record<string, JsonValue>>;

export function paramPointer(parent: string, key: string | number): string {
  return `${parent}/${typeof key === 'number' ? key : key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

function mapParams(params: Params, replace: (value: JsonValue, pointer: string) => { readonly with: unknown } | undefined): Readonly<Record<string, unknown>> {
  const walk = (value: JsonValue, pointer: string): unknown => {
    const replaced = replace(value, pointer);
    if (replaced !== undefined) return replaced.with;
    if (value === null || typeof value !== 'object') return value;
    if (isReadonlyArray(value)) return Object.freeze(value.map((item, index) => walk(item, paramPointer(pointer, index))));
    return walkObject(value, pointer);
  };
  const walkObject = (value: Params, pointer: string): Readonly<Record<string, unknown>> =>
    Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, paramPointer(pointer, key))])));
  return walkObject(params, '');
}

export function keyedParams(params: Params | undefined, templates: readonly ParamTemplate[]): Params {
  const pointers = new Set(templates.map(({ pointer }) => pointer));
  return mapParams(params ?? {}, (_value, pointer) => (pointers.has(pointer) ? { with: `{{param:fill:${pointer}}}` } : undefined)) as Params;
}

export function codeParams(params: Params | undefined, secrets: ReadonlyMap<string, Secret>): Readonly<Record<string, unknown>> {
  return mapParams(params ?? {}, (value) => {
    if (value === null || typeof value !== 'object' || isReadonlyArray(value)) return undefined;
    const { kind, name, purpose } = value as Params;
    const secret = kind === 'secret' && typeof name === 'string' ? secrets.get(name) : undefined;
    return secret === undefined || secret.purpose !== purpose ? undefined : { with: secret };
  });
}

export function quoteText(text: string): string {
  const quoted = JSON.stringify(text);
  return text.includes("'") ? quoted : `'${quoted.slice(1, -1).replaceAll('\\"', '"')}'`;
}

export function memberOf(key: string): string {
  if (/^[A-Za-z_$][\w$]*$/u.test(key)) return `.${key}`;
  const index = Number(key);
  return `[${Number.isSafeInteger(index) && String(index) === key ? key : quoteText(key)}]`;
}

export function paramExpression(pointer: string): string {
  return `params${pointer.split('/').slice(1).map((part) => memberOf(part.replaceAll('~1', '/').replaceAll('~0', '~'))).join('')}`;
}

export function spelledParam(code: string, templates: readonly ParamTemplate[], fixed: readonly string[] = []): ParamTemplate | undefined {
  return templates.find(({ value }) => spellsAny(code, [value], fixed.filter((text) => splitAtWord(text, value).length === 1)));
}

export function fixedTexts(templates: readonly ParamTemplate[], params: Params | undefined): readonly string[] {
  const pointers = new Set(templates.map(({ pointer }) => pointer));
  const fixed: string[] = [];
  mapParams(params ?? {}, (value, pointer) => {
    if (typeof value === 'string' && !pointers.has(pointer)) fixed.push(value);
    return undefined;
  });
  return fixed;
}

export function ambiguousTemplates(templates: readonly ParamTemplate[], texts: readonly string[]): ReadonlySet<ParamTemplate> {
  return new Set(templates.filter((template) =>
    templates.some((other) => other !== template && other.value === template.value) || texts.some((text) => splitAtWord(text, template.value).length > 1)));
}

export function splitAtWord(text: string, value: string): readonly string[] {
  const pieces: string[] = [];
  let from = 0;
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at)) {
    const end = at + value.length;
    if (joins(text, at) || joins(text, end)) {
      at += 1;
      continue;
    }
    pieces.push(text.slice(from, at));
    from = end;
    at = end;
  }
  return [...pieces, text.slice(from)];
}

function joins(text: string, at: number): boolean {
  return WORD_CHAR.test(text[at - 1] ?? '') && WORD_CHAR.test(text[at] ?? '');
}
