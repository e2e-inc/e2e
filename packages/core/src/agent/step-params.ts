import { isReadonlyArray } from '../internal/objects.ts';
import type { JsonValue, Secret } from '../types.ts';
import { spellsAny } from './code-source.ts';

const WORD_EDGE = /[\p{L}\p{N}]/u;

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

export function spelledParam(code: string, templates: readonly ParamTemplate[]): ParamTemplate | undefined {
  return templates.find(({ value }) => spellsAny(code, [value]));
}

export function ambiguousTemplates(templates: readonly ParamTemplate[], params: Params | undefined, instruction: string): ReadonlySet<ParamTemplate> {
  const pointers = new Set(templates.map(({ pointer }) => pointer));
  const fixed: string[] = [];
  mapParams(params ?? {}, (value, pointer) => {
    if (typeof value === 'string' && !pointers.has(pointer)) fixed.push(value);
    return undefined;
  });
  return new Set(templates.filter((template) =>
    templates.some((other) => other !== template && other.value === template.value) || [instruction, ...fixed].some((text) => holdsWord(text, template.value))));
}

function holdsWord(text: string, value: string): boolean {
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
    if (!WORD_EDGE.test(text[at - 1] ?? '') && !WORD_EDGE.test(text[at + value.length] ?? '')) return true;
  }
  return false;
}
