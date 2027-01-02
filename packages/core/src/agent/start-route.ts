import { bound, collapseText } from '../internal/text.ts';
import { isMinted } from './locator-code.ts';
import type { ParamTemplate } from './step-params.ts';

const MAX_ROUTE_CHARS = 240;
const ANY = '*';
const ADDRESS = /^[a-z][a-z\d+.-]*:\/\//iu;
const HASH_ROUTE = /^#!?\//u;
const FRESH_WORD = /^(?=.*\d)(?=.*[a-z])[a-z\d]{4,}$/iu;
const VARYING = /[\p{L}\p{N}]*\p{N}[\p{L}\p{N}]*(?:[.,:/]\p{N}+)*/gu;

export function routeOf(location: string, basePath: string | undefined, templates: readonly ParamTemplate[]): string {
  const route = ADDRESS.test(location) && URL.canParse(location)
    ? addressRoute(new URL(location), basePath).split('/').map((part) => pathPart(part, templates)).join('/')
    : collapseText(withPointers(location, templates)).replace(VARYING, '#');
  return bound(route, MAX_ROUTE_CHARS);
}

export function isSameRoute(recorded: string, now: string): boolean {
  const parts = now.split('/');
  const known = recorded.split('/');
  return known.length === parts.length && known.every((part, index) => part === ANY || part === parts[index]);
}

function addressRoute({ protocol, pathname, hash }: URL, basePath = '/'): string {
  const base = basePath.replace(/\/+$/u, '');
  const inBase = pathname === base || pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : pathname;
  const path = protocol === 'file:' ? `/${pathname.slice(pathname.lastIndexOf('/') + 1)}` : inBase.replace(/\/+$/u, '') || '/';
  return HASH_ROUTE.test(hash) ? `${path}${hash.replace(/\?.*$/u, '').replace(/\/+$/u, '')}` : path;
}

function pathPart(part: string, templates: readonly ParamTemplate[]): string {
  const named = withPointers(decoded(part), templates);
  if (named.includes('{{')) return named;
  return isMinted(named) || named.split(/[^a-z\d]+/iu).some((word) => FRESH_WORD.test(word)) ? ANY : named;
}

function withPointers(text: string, templates: readonly ParamTemplate[]): string {
  return templates.filter(({ value }) => value.length >= 3).toSorted((one, other) => other.value.length - one.value.length)
    .reduce((named, { pointer, value }) => named.replaceAll(value, `{{${pointer.slice(1)}}}`), text);
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
