import { StringDecoder } from 'node:string_decoder';
import { MIN_SECRET_LENGTH, secretLength } from '../config/secrets.ts';

const SAFE_ANCHOR_RUNS = /[A-Za-z0-9._-]+/g;

function commonAnchor(value: string, forms: readonly string[]): string | undefined {
  if (forms.length <= 1) return undefined;
  let best = '';
  for (const match of value.matchAll(SAFE_ANCHOR_RUNS)) {
    const candidate = match[0];
    if (candidate.length > best.length) best = candidate;
  }
  if (best.length === 0) return undefined;
  return forms.every((form) => form.includes(best)) ? best : undefined;
}

interface Span {
  readonly start: number;
  readonly end: number;
  readonly marker: string;
}

function replaceSpans(text: string, entries: readonly (readonly [string, string])[]): string {
  const kept: Span[] = [];
  for (let e = 0; e < entries.length; e += 1) {
    const [form, marker] = entries[e]!;
    let hit = text.indexOf(form, 0);
    while (hit !== -1) {
      const end = hit + form.length;
      let blockedEnd = -1;
      for (let k = 0; k < kept.length; k += 1) {
        const span = kept[k]!;
        if (hit < span.end && end > span.start) {
          if (blockedEnd === -1 || span.end < blockedEnd) blockedEnd = span.end;
        }
      }
      if (blockedEnd !== -1) {
        hit = text.indexOf(form, blockedEnd);
        continue;
      }
      kept.push({ start: hit, end, marker });
      if (kept.length > 64) return replaceMultiPass(text, entries);
      hit = text.indexOf(form, end);
    }
  }
  if (kept.length === 0) return text;
  if (kept.length > 1) kept.sort((a, b) => a.start - b.start);
  let out = '';
  let pos = 0;
  for (let i = 0; i < kept.length; i += 1) {
    const span = kept[i]!;
    out += text.slice(pos, span.start) + span.marker;
    pos = span.end;
  }
  return pos < text.length ? out + text.slice(pos) : out;
}

function replaceMultiPass(text: string, entries: readonly (readonly [string, string])[]): string {
  let pieces = [text];
  for (const [form, marker] of entries) {
    const next: string[] = [];
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index]!;
      if (index % 2 === 1) {
        next.push(piece);
        continue;
      }
      let at = 0;
      let hit = piece.indexOf(form, at);
      while (hit !== -1) {
        next.push(piece.slice(at, hit), marker);
        at = hit + form.length;
        hit = piece.indexOf(form, at);
      }
      next.push(piece.slice(at));
    }
    pieces = next;
  }
  return pieces.join('');
}

interface SecretGroup {
  readonly anchor: string | undefined;
  readonly forms: readonly (readonly [string, string])[];
}

export function createRedactor(secrets: Iterable<readonly [string, string]>): (text: string) => string {
  const markers = new Map<string, string>();
  const forms = new Map<string, string>();
  const groupForms: { readonly value: string; readonly owned: (readonly [string, string])[] }[] = [];
  for (const [name, value] of secrets) {
    if (value === '') continue;
    const marker = `<secret:${name}>`;
    markers.set(marker, marker);
    const owned: (readonly [string, string])[] = [];
    for (const form of writtenForms(value)) {
      if (!forms.has(form)) {
        forms.set(form, marker);
        owned.push([form, marker]);
      }
    }
    if (owned.length > 0) groupForms.push({ value, owned });
  }
  if (forms.size === 0) return (text) => text;
  const sortedMarkers = [...markers].toSorted(([a], [b]) => b.length - a.length);
  const groups: SecretGroup[] = groupForms.map(({ value, owned }) => ({
    anchor: commonAnchor(
      value,
      owned.map(([form]) => form),
    ),
    forms: owned,
  }));
  return (text) => {
    if (text === '') return '';
    let matched: (readonly [string, string])[] | undefined;
    for (let g = 0; g < groups.length; g += 1) {
      const group = groups[g]!;
      if (group.anchor !== undefined && !text.includes(group.anchor)) continue;
      const groupEntries = group.forms;
      for (let f = 0; f < groupEntries.length; f += 1) {
        const entry = groupEntries[f]!;
        if (!text.includes(entry[0])) continue;
        if (matched === undefined) matched = [entry];
        else matched.push(entry);
      }
    }
    if (matched === undefined) return text;
    if (matched.length > 1) matched.sort(([a], [b]) => b.length - a.length);
    if (text.includes('<secret:')) {
      const active = sortedMarkers.filter(([marker]) => text.includes(marker));
      if (active.length > 0) return replaceSpans(text, [...active, ...matched]);
    }
    if (matched.length === 1) {
      const [form, marker] = matched[0]!;
      return text.replaceAll(form, () => marker);
    }
    return replaceSpans(text, matched);
  };
}

function writtenForms(value: string): ReadonlySet<string> {
  const trimmed = value.trim();
  const values = trimmed !== value && secretLength(trimmed) >= MIN_SECRET_LENGTH ? [value, trimmed] : [value];
  return new Set(values.flatMap(encodedForms));
}

function encodedForms(value: string): string[] {
  const wellFormed = Buffer.from(value).toString();
  return [
    value,
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(wellFormed),
    encodeURI(wellFormed),
    new URLSearchParams([['', value]]).toString().slice(1),
  ];
}

/** An append-only list of secret names and values. */
export type SecretList = readonly (readonly [string, string])[];

/** Values a ledger redacts without holding them; see `SecretLedger`. */
export interface SecretsBeside {
  /** Moves whenever `values` or `providerKeys` would return a different set. */
  readonly revision: number;
  values(): SecretList;
  /** The keys the run's model providers and agents sign in with, which are not secrets of the app. */
  providerKeys(): SecretList;
}

const NOTHING_BESIDE: SecretsBeside = { revision: 0, values: () => [], providerKeys: () => [] };

/**
 * The attempt's registered secret values and their redactor, in one owner.
 *
 * Static credential passwords are known up front; a provider-backed value
 * exists only once the resolver produces it at fill time. Registration
 * invalidates the memoized redactor, so every consumer holding `redact`
 * replaces a value from the moment it exists. Matching is exact: the value as
 * written or without surrounding whitespace, JSON-escaped, or URL-encoded.
 */
export class SecretLedger {
  private readonly values: [string, string][] = [];
  private compiled: {
    readonly redact: (text: string) => string;
    readonly forms: readonly string[];
    readonly hasAppSecrets: boolean;
    readonly redactsAnything: boolean;
  } | undefined;
  private besideRevision = -1;

  /**
   * `beside` names values the ledger redacts and does not hold: what other
   * owners in the process share (`run/secrecy.ts`). They are read again
   * whenever its revision moves, so a value is redacted from the moment it is
   * shared and no longer once its owner is gone. `entries` stays the
   * ledger's own.
   */
  constructor(
    initial: Iterable<readonly [string, string]> = [],
    private readonly beside: SecretsBeside = NOTHING_BESIDE,
  ) {
    for (const [name, value] of initial) this.register(name, value);
  }

  /** Registers one resolved value, and says whether it was new; earlier values for the name keep redacting. */
  register(name: string, value: string): boolean {
    if (this.values.some(([n, v]) => n === name && v === value)) return false;
    this.values.push([name, value]);
    this.compiled = undefined;
    return true;
  }

  /** Whether this ledger or a session beside it holds an app secret value. */
  get hasAppSecrets(): boolean {
    return this.compile().hasAppSecrets;
  }

  /** Whether the ledger redacts anything at all: its own values, the ones beside it, or a provider key. */
  get redactsAnything(): boolean {
    return this.compile().redactsAnything;
  }

  private compile(): {
    readonly redact: (text: string) => string;
    readonly forms: readonly string[];
    readonly hasAppSecrets: boolean;
    readonly redactsAnything: boolean;
  } {
    const { revision } = this.beside;
    if (this.compiled === undefined || revision !== this.besideRevision) {
      this.besideRevision = revision;
      const besideValues = this.beside.values();
      const providerKeys = this.beside.providerKeys();
      const hasAppSecrets =
        this.values.some(([, value]) => value !== '') || besideValues.some(([, value]) => value !== '');
      const redactsAnything = hasAppSecrets || providerKeys.length > 0;
      const all = [...this.values, ...besideValues, ...providerKeys];
      const forms = new Set<string>();
      for (const [, value] of all) {
        if (value !== '') for (const form of writtenForms(value)) forms.add(form);
      }
      this.compiled = { redact: createRedactor(all), forms: [...forms], hasAppSecrets, redactsAnything };
    }
    return this.compiled;
  }

  /** Checks the literal output, including text inside known markers that redact deliberately skips. */
  containsSecret(text: string): boolean {
    return this.compile().forms.some((form) => text.includes(form));
  }

  /** Bound so it can be handed out as a plain function. */
  readonly redact = (text: string): string => this.compile().redact(text);

  /** Every registered name and value, in registration order. */
  entries(): SecretList {
    return this.values.map(([name, value]) => [name, value] as const);
  }
}

const MAX_HELD_LINE_CHARS = 65_536;

export class StreamRedactor {
  private readonly decoder = new StringDecoder('utf8');
  private held = '';
  private decodedBytes = false;

  constructor(private readonly ledger: Pick<SecretLedger, 'redact' | 'redactsAnything'>) {}

  push(chunk: string | Uint8Array): string {
    if (chunk.length === 0) return '';
    let decoded: string;
    if (typeof chunk === 'string') {
      if (this.decodedBytes) {
        this.decodedBytes = false;
        decoded = this.decoder.end() + chunk;
      } else {
        decoded = chunk;
      }
    } else {
      this.decodedBytes = true;
      decoded = this.decoder.write(chunk);
    }
    const text = this.held === '' ? decoded : this.held + decoded;
    if (!this.ledger.redactsAnything) {
      this.held = '';
      return text;
    }
    const lineEnd = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
    const cut = text.length - lineEnd > MAX_HELD_LINE_CHARS ? text.length : lineEnd;
    if (cut === 0) {
      this.held = text;
      return '';
    }
    if (cut === text.length) {
      this.held = '';
      return this.ledger.redact(text);
    }
    this.held = text.slice(cut);
    return this.ledger.redact(text.slice(0, cut));
  }

  flush(): string {
    const tail = this.decodedBytes ? this.decoder.end() : '';
    this.decodedBytes = false;
    const text = this.held === '' ? tail : this.held + tail;
    this.held = '';
    return text === '' ? '' : this.ledger.redact(text);
  }
}
