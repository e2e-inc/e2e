import { withoutLayout } from '../internal/code-tokens.ts';
import { sha256Hex } from '../internal/ids.ts';
import type { ReplayKind } from './identity.ts';
import { KEY_CONTEXT_FIELDS, readKeyContext, type RecordedModel, type KeyContext } from './provenance.ts';

export const REPLAY_FORMAT = 'replay-1';

const REPLAY_LANGUAGE = 'js';
const HEADER_EDGE = '---';
const OPENING_FENCE = /^(`{3,})[ \t]*([^\s`]*)[^`]*$/u;
const CLOSING_FENCE = /^ {0,3}(`{3,})[ \t]*$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const MAX_LABEL_CHARS = 300;
const ALERT_DIGESTS = /^[a-f0-9]{16}(?: [a-f0-9]{16})*$/u;

export interface ReplayRecording {
  readonly key: string;
  readonly kind: ReplayKind;
  readonly summary: string;
  readonly actions: number;
  readonly test: string;
  readonly target: string;
  readonly call: string;
  readonly keyedBy: KeyContext;
  readonly recordedBy?: RecordedModel;
  readonly alerts?: readonly string[];
  readonly route?: string;
  readonly body: string;
}

export type ParsedReplay =
  | { readonly status: 'hit'; readonly recording: ReplayRecording; readonly firstLine: number; readonly edited: boolean }
  | { readonly status: 'invalid'; readonly reason: string; readonly key?: string; readonly edited: boolean };

function normalized(body: string): string {
  return body.replaceAll('\r\n', '\n').trim();
}

function checksum(body: string): string {
  return sha256Hex(withoutLayout(normalized(body)));
}

const PLAIN_VALUE = /^[\p{L}\p{N}](?:.*\S)?$/u;
const NEEDS_QUOTES = /[\p{Cc}\p{Cs}\u2028\u2029\uFEFF]|:\s|:$|\s#/u;
const UNPRINTABLE = /[\p{Cc}\u2028\u2029\uFEFF]/gu;

function yamlValue(value: string): string {
  if (PLAIN_VALUE.test(value) && !NEEDS_QUOTES.test(value)) return value;
  return JSON.stringify(value).replace(UNPRINTABLE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function readYamlValue(text: string): string | undefined {
  if (/^'.*'$/u.test(text)) return text.slice(1, -1).replaceAll("''", "'");
  if (!text.startsWith('"')) return text;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

export function serializeReplay(recording: ReplayRecording): string {
  const { body, summary, actions, test, target, kind, key, call, keyedBy, recordedBy, alerts = [], route } = recording;
  const fields = {
    format: REPLAY_FORMAT,
    test,
    target,
    kind,
    actions: String(actions),
    ...(recordedBy === undefined ? {} : { provider: recordedBy.provider, model: recordedBy.model }),
    key,
    call,
    'keyed-by': KEY_CONTEXT_FIELDS.map((field) => `${field}=${keyedBy[field]}`).join(' '),
    ...(route === undefined ? {} : { route }),
    ...(alerts.length === 0 ? {} : { alerts: alerts.join(' ') }),
    checksum: checksum(body),
    summary,
  };
  const lines = Object.entries(fields).map(([name, value]) => `${name}: ${yamlValue(value)}`);
  const code = normalized(body);
  const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/gu) ?? []).map((run) => run.length + 1)));
  return `${[HEADER_EDGE, ...lines, HEADER_EDGE].join('\n')}\n\n${fence}${REPLAY_LANGUAGE}\n${code}\n${fence}\n`;
}

function isLabel(value: string | undefined): value is string {
  return value !== undefined && value !== '' && value.length <= MAX_LABEL_CHARS;
}

function isKind(value: unknown): value is ReplayKind {
  return value === 'act';
}

function readHeader(lines: readonly string[]): ReadonlyMap<string, string> {
  const unfolded = lines.join('\n').replace(/\n[ \t]+/gu, ' ').split('\n');
  return new Map(unfolded.flatMap((line) => {
    const at = line.indexOf(':');
    const value = at === -1 ? undefined : readYamlValue(line.slice(at + 1).trim());
    return value === undefined ? [] : [[line.slice(0, at), value] as const];
  }));
}

interface CodeBlock {
  readonly language: string;
  readonly start: number;
  readonly end: number;
}

function codeBlock(lines: readonly string[], from: number): CodeBlock | undefined {
  const opening = lines.findIndex((line, index) => index >= from && line.trim() !== '');
  const [, fence, language = ''] = OPENING_FENCE.exec(lines[opening] ?? '') ?? [];
  if (fence === undefined) return undefined;
  const end = lines.findIndex((line, index) => index > opening && (CLOSING_FENCE.exec(line)?.[1]?.length ?? 0) >= fence.length);
  return end === -1 || lines.slice(end + 1).some((line) => line.trim() !== '') ? undefined : { language, start: opening + 1, end };
}

export function parseReplay(source: string): ParsedReplay {
  const lines = source.replaceAll('\r\n', '\n').split('\n');
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === HEADER_EDGE);
  if (lines[0]?.trimEnd() !== HEADER_EDGE || end === -1) return { status: 'invalid', reason: `the file does not start with a header between two ${HEADER_EDGE} lines`, edited: true };
  const header = readHeader(lines.slice(1, end));
  const block = codeBlock(lines, end + 1);
  const code = lines.slice(block?.start, block?.end);
  const body = code.join('\n');
  const edited = block === undefined || header.get('checksum') !== checksum(body);
  const [format, key = '', kind, summary, test, target, call = ''] = ['format', 'key', 'kind', 'summary', 'test', 'target', 'call'].map((name) => header.get(name));
  const keyed = DIGEST.test(key) ? { key } : {};
  const invalid = (reason: string): ParsedReplay => ({ status: 'invalid', reason, ...keyed, edited });
  if (format !== REPLAY_FORMAT) return invalid(`unknown format ${JSON.stringify(format)}; this version reads ${REPLAY_FORMAT}`);
  if (block === undefined) return invalid('the header is not followed by exactly one fenced code block');
  if (block.language !== REPLAY_LANGUAGE) return invalid(`unknown language ${JSON.stringify(block.language)}; this version runs ${REPLAY_LANGUAGE}`);
  if (!DIGEST.test(key)) return invalid('invalid header field key');
  if (!isKind(kind)) return invalid('invalid header field kind');
  if (!isLabel(summary)) return invalid('invalid header field summary');
  const actions = /^\d+$/u.test(header.get('actions') ?? '') ? Number(header.get('actions')) : Number.NaN;
  if (!Number.isSafeInteger(actions)) return invalid('invalid header field actions');
  if (!isLabel(test) || !isLabel(target)) return invalid('invalid header field test or target');
  if (!DIGEST.test(call)) return invalid('invalid header field call');
  const keyedBy = readKeyContext(Object.fromEntries((header.get('keyed-by') ?? '').split(' ').map((field) => field.split('='))));
  if (keyedBy === undefined) return invalid('invalid header field keyed-by');
  const alerts = header.get('alerts');
  if (alerts !== undefined && !ALERT_DIGESTS.test(alerts)) return invalid('invalid header field alerts');
  const route = header.get('route');
  if (route !== undefined && !isLabel(route)) return invalid('invalid header field route');
  if (body.trim() === '') return invalid('the recording holds no code');
  const [provider, model] = [header.get('provider'), header.get('model')];
  return {
    status: 'hit',
    edited,
    firstLine: block.start + 1 + code.findIndex((line) => line.trim() !== ''),
    recording: { key, kind, summary, actions, test, target, call, keyedBy, ...(isLabel(provider) && isLabel(model) ? { recordedBy: { provider, model } } : {}), ...(alerts === undefined ? {} : { alerts: alerts.split(' ') }), ...(route === undefined ? {} : { route }), body: normalized(body) },
  };
}

const MAX_SLUG_CHARS = 60;

export function recordingTitle(testId: string): string {
  const [file = '', ...titles] = testId.split('::');
  const decoded = titles.map((title) => {
    try {
      return decodeURIComponent(title);
    } catch {
      return title;
    }
  });
  return [file, ...decoded].join('::').replace(/\p{Cc}/gu, ' ');
}

export function recordingSlug(title: string): string {
  const [file = '', ...titles] = title.split('::');
  const base = file.slice(file.lastIndexOf('/') + 1).split('.')[0] ?? '';
  const words = [base, ...titles]
    .join(' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word !== '');
  let slug = '';
  for (const word of words) {
    const next = slug === '' ? word : `${slug}-${word}`;
    if (next.length > MAX_SLUG_CHARS) break;
    slug = next;
  }
  return slug === '' ? 'step' : slug;
}
