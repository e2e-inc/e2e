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

interface RedactorState {
  readonly markers: Map<string, string>;
  readonly forms: Map<string, string>;
  readonly groups: SecretGroup[];
  sortedMarkers: (readonly [string, string])[];
  markersDirty: boolean;
}

function appendSecret(state: RedactorState, name: string, value: string): void {
  if (value === '') return;
  const marker = `<secret:${name}>`;
  if (!state.markers.has(marker)) {
    state.markers.set(marker, marker);
    state.markersDirty = true;
  }
  const owned: (readonly [string, string])[] = [];
  for (const form of writtenForms(value)) {
    if (!state.forms.has(form)) {
      state.forms.set(form, marker);
      owned.push([form, marker]);
    }
  }
  if (owned.length > 0) {
    state.groups.push({
      anchor: commonAnchor(
        value,
        owned.map(([form]) => form),
      ),
      forms: owned,
    });
  }
}

function redactWithState(state: RedactorState, text: string): string {
  if (text === '' || state.forms.size === 0) return text;
  const groups = state.groups;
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
    if (state.markersDirty) {
      state.sortedMarkers = [...state.markers].toSorted(([a], [b]) => b.length - a.length);
      state.markersDirty = false;
    }
    const active = state.sortedMarkers.filter(([marker]) => text.includes(marker));
    if (active.length > 0) return replaceSpans(text, [...active, ...matched]);
  }
  if (matched.length === 1) {
    const [form, marker] = matched[0]!;
    return text.replaceAll(form, () => marker);
  }
  return replaceSpans(text, matched);
}

export function createRedactor(secrets: Iterable<readonly [string, string]>): (text: string) => string {
  const state: RedactorState = {
    markers: new Map(),
    forms: new Map(),
    groups: [],
    sortedMarkers: [],
    markersDirty: false,
  };
  for (const [name, value] of secrets) appendSecret(state, name, value);
  if (state.forms.size === 0) return (text) => text;
  return (text) => redactWithState(state, text);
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
  private readonly seenByName = new Map<string, Set<string>>();
  private compiled: {
    readonly state: RedactorState;
    hasAppSecrets: boolean;
    redactsAnything: boolean;
    ownCount: number;
    hasBeside: boolean;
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
    let seen = this.seenByName.get(name);
    if (seen?.has(value) === true) return false;
    if (seen === undefined) {
      seen = new Set();
      this.seenByName.set(name, seen);
    }
    seen.add(value);
    this.values.push([name, value]);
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

  private compile() {
    const { revision } = this.beside;
    if (this.compiled === undefined || revision !== this.besideRevision || (this.compiled.hasBeside && this.compiled.ownCount < this.values.length)) {
      this.besideRevision = revision;
      const besideValues = this.beside.values();
      const providerKeys = this.beside.providerKeys();
      const hasBeside = besideValues.length > 0 || providerKeys.length > 0;
      const hasAppSecrets =
        this.values.some(([, value]) => value !== '') || besideValues.some(([, value]) => value !== '');
      const redactsAnything = hasAppSecrets || providerKeys.length > 0;
      const state: RedactorState = {
        markers: new Map(),
        forms: new Map(),
        groups: [],
        sortedMarkers: [],
        markersDirty: false,
      };
      for (const [name, value] of this.values) appendSecret(state, name, value);
      for (const [name, value] of besideValues) appendSecret(state, name, value);
      for (const [name, value] of providerKeys) appendSecret(state, name, value);
      this.compiled = { state, hasAppSecrets, redactsAnything, ownCount: this.values.length, hasBeside };
      return this.compiled;
    }
    if (this.compiled.ownCount < this.values.length) {
      for (let i = this.compiled.ownCount; i < this.values.length; i += 1) {
        const [name, value] = this.values[i]!;
        if (value !== '') {
          this.compiled.hasAppSecrets = true;
          this.compiled.redactsAnything = true;
          appendSecret(this.compiled.state, name, value);
        }
      }
      this.compiled.ownCount = this.values.length;
    }
    return this.compiled;
  }

  /** Checks the literal output, including text inside known markers that redact deliberately skips. */
  containsSecret(text: string): boolean {
    for (const form of this.compile().state.forms.keys()) {
      if (text.includes(form)) return true;
    }
    return false;
  }

  /** Bound so it can be handed out as a plain function. */
  readonly redact = (text: string): string => redactWithState(this.compile().state, text);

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
