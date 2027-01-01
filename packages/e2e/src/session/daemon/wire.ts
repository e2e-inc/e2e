import { ERROR_CATEGORIES, type ErrorCategory } from '@e2e-dev/core/lib/internal/errors';
import type { LineParser } from '../../internal/local-socket.ts';
import { parseToolContract, type ToolContract } from '../../session-tools/tool-contract-validate.ts';
import { parseOpenSessionOptions, sanitizeRecord, type OpenSessionOptions } from '../open-options-validate.ts';

export const SESSION_PROTOCOL = 1;

type NoticeLevel = 'info' | 'warning' | 'error';

type SessionContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

interface SessionInfoWire {
  readonly id: string;
  readonly kind: 'standalone' | 'attached';
  readonly target: string;
  readonly platform?: string | undefined;
  readonly engine?: { readonly name: string; readonly version: string } | undefined;
  readonly headed: boolean;
  readonly actions: number;
  readonly openedAt: string;
  readonly lastActivityAt: string;
  readonly outputDir?: string | undefined;
}

export type DaemonRequest =
  | { readonly type: 'open'; readonly options: OpenSessionOptions }
  | { readonly type: 'list' }
  | { readonly type: 'tools'; readonly session?: string | undefined; readonly tool?: string | undefined }
  | { readonly type: 'call'; readonly session?: string | undefined; readonly tool: string; readonly args: Record<string, unknown> }
  | { readonly type: 'close'; readonly session?: string | undefined; readonly all?: boolean | undefined };

export interface ClientEnvelope {
  readonly protocol: number;
  readonly version: string;
  readonly token: string;
  readonly request: DaemonRequest;
}

type CatalogReplyPayload =
  | {
      readonly kind: 'list';
      readonly sessionId: string;
      readonly target: string;
      readonly text: string;
      readonly tools: readonly ToolContract[];
    }
  | {
      readonly kind: 'detail';
      readonly sessionId: string;
      readonly target: string;
      readonly text: string;
      readonly tool: ToolContract;
    };

interface OpenedReplyWire {
  readonly type: 'opened';
  readonly sessionId: string;
  readonly target: string;
  readonly platform?: string | undefined;
  readonly engine?: { readonly name: string; readonly version: string } | undefined;
  readonly headed: boolean;
  readonly outputDir?: string | undefined;
  readonly text: string;
}

interface SessionsReplyWire {
  readonly type: 'sessions';
  readonly scope: string;
  readonly sessions: SessionInfoWire[];
}

interface CatalogReplyWire {
  readonly type: 'catalog';
  readonly catalog: CatalogReplyPayload;
}

interface CalledReplyWire {
  readonly type: 'called';
  readonly sessionId: string;
  readonly outputDir?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly errorCategory?: ErrorCategory | undefined;
  readonly result: {
    readonly content: SessionContentPart[];
    readonly isError?: boolean | undefined;
  };
}

interface ClosedReplyWire {
  readonly type: 'closed';
  readonly closed: boolean;
  readonly text: string;
}

export type DaemonReply =
  | { readonly type: 'accepted' }
  | { readonly type: 'notice'; readonly level: NoticeLevel; readonly message: string }
  | OpenedReplyWire
  | SessionsReplyWire
  | CatalogReplyWire
  | CalledReplyWire
  | ClosedReplyWire
  | {
      readonly type: 'error';
      readonly category: ErrorCategory;
      readonly code: string;
      readonly message: string;
      readonly stopping?: boolean | undefined;
    };

export type RequestKind = DaemonRequest['type'];

export type DaemonReplyMap = {
  readonly open: OpenedReplyWire;
  readonly list: SessionsReplyWire;
  readonly tools: CatalogReplyWire;
  readonly call: CalledReplyWire;
  readonly close: ClosedReplyWire;
};

const NOTICE_LEVELS = new Set<NoticeLevel>(['info', 'warning', 'error']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isErrorCategory(value: unknown): value is ErrorCategory {
  return typeof value === 'string' && ERROR_CATEGORIES.has(value);
}

function isNoticeLevel(value: unknown): value is NoticeLevel {
  return typeof value === 'string' && NOTICE_LEVELS.has(value as NoticeLevel);
}

function optionalString(value: unknown): { readonly ok: boolean; readonly value?: string } {
  if (value === undefined) return { ok: true };
  return typeof value === 'string' ? { ok: true, value } : { ok: false };
}

function optionalNonEmptyString(value: unknown): { readonly ok: boolean; readonly value?: string } {
  if (value === undefined) return { ok: true };
  return isNonEmptyString(value) ? { ok: true, value } : { ok: false };
}

function optionalBoolean(value: unknown): { readonly ok: boolean; readonly value?: boolean } {
  if (value === undefined) return { ok: true };
  return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
}

function parseEngine(value: unknown): { readonly ok: boolean; readonly value?: { readonly name: string; readonly version: string } } {
  if (value === undefined) return { ok: true };
  if (!isRecord(value)) return { ok: false };
  const name = value['name'];
  const version = value['version'];
  if (typeof name !== 'string' || typeof version !== 'string') return { ok: false };
  return { ok: true, value: { name, version } };
}

function parseContentPart(value: unknown): SessionContentPart | undefined {
  if (!isRecord(value)) return undefined;
  if (value['type'] === 'text' && typeof value['text'] === 'string') {
    return { type: 'text', text: value['text'] };
  }
  if (value['type'] === 'image' && typeof value['data'] === 'string' && typeof value['mimeType'] === 'string') {
    return { type: 'image', data: value['data'], mimeType: value['mimeType'] };
  }
  return undefined;
}

function parseSessionInfo(value: unknown): SessionInfoWire | undefined {
  if (!isRecord(value)) return undefined;
  const id = value['id'];
  const kind = value['kind'];
  const target = value['target'];
  const headed = value['headed'];
  const actions = value['actions'];
  const openedAt = value['openedAt'];
  const lastActivityAt = value['lastActivityAt'];
  if (typeof id !== 'string' || (kind !== 'standalone' && kind !== 'attached') || typeof target !== 'string') return undefined;
  if (typeof headed !== 'boolean' || typeof actions !== 'number' || !Number.isSafeInteger(actions) || actions < 0) return undefined;
  if (typeof openedAt !== 'string' || typeof lastActivityAt !== 'string') return undefined;
  const platform = optionalString(value['platform']);
  const outputDir = optionalString(value['outputDir']);
  const engine = parseEngine(value['engine']);
  if (!platform.ok || !outputDir.ok || !engine.ok) return undefined;
  return {
    id,
    kind,
    target,
    headed,
    actions,
    openedAt,
    lastActivityAt,
    ...(platform.value === undefined ? {} : { platform: platform.value }),
    ...(engine.value === undefined ? {} : { engine: engine.value }),
    ...(outputDir.value === undefined ? {} : { outputDir: outputDir.value }),
  };
}

function parseCatalog(value: unknown): CatalogReplyPayload | undefined {
  if (!isRecord(value)) return undefined;
  const sessionId = value['sessionId'];
  const target = value['target'];
  const text = value['text'];
  if (typeof sessionId !== 'string' || typeof target !== 'string' || typeof text !== 'string') return undefined;
  if (value['kind'] === 'list') {
    if (!Array.isArray(value['tools'])) return undefined;
    const tools: ToolContract[] = [];
    for (const item of value['tools']) {
      const parsed = parseToolContract(item);
      if (parsed === undefined) return undefined;
      tools.push(parsed);
    }
    return { kind: 'list', sessionId, target, text, tools };
  }
  if (value['kind'] === 'detail') {
    const tool = parseToolContract(value['tool']);
    if (tool === undefined) return undefined;
    return { kind: 'detail', sessionId, target, text, tool };
  }
  return undefined;
}

function parseDaemonRequest(value: unknown): DaemonRequest | undefined {
  if (!isRecord(value)) return undefined;
  switch (value['type']) {
    case 'open': {
      const parsed = parseOpenSessionOptions(value['options']);
      return parsed.success ? { type: 'open', options: parsed.data } : undefined;
    }
    case 'list':
      return { type: 'list' };
    case 'tools': {
      const session = optionalNonEmptyString(value['session']);
      const tool = optionalNonEmptyString(value['tool']);
      if (!session.ok || !tool.ok) return undefined;
      return {
        type: 'tools',
        ...(session.value === undefined ? {} : { session: session.value }),
        ...(tool.value === undefined ? {} : { tool: tool.value }),
      };
    }
    case 'call': {
      const session = optionalNonEmptyString(value['session']);
      const tool = value['tool'];
      const args = value['args'];
      if (!session.ok || !isNonEmptyString(tool) || !isRecord(args)) return undefined;
      return {
        type: 'call',
        ...(session.value === undefined ? {} : { session: session.value }),
        tool,
        args: sanitizeRecord(args),
      };
    }
    case 'close': {
      const session = optionalNonEmptyString(value['session']);
      const all = optionalBoolean(value['all']);
      if (!session.ok || !all.ok) return undefined;
      return {
        type: 'close',
        ...(session.value === undefined ? {} : { session: session.value }),
        ...(all.value === undefined ? {} : { all: all.value }),
      };
    }
    default:
      return undefined;
  }
}

function parseOpenedReply(value: unknown): OpenedReplyWire | undefined {
  if (!isRecord(value) || value['type'] !== 'opened') return undefined;
  const sessionId = value['sessionId'];
  const target = value['target'];
  const headed = value['headed'];
  const text = value['text'];
  if (typeof sessionId !== 'string' || typeof target !== 'string' || typeof headed !== 'boolean' || typeof text !== 'string') return undefined;
  const platform = optionalString(value['platform']);
  const outputDir = optionalString(value['outputDir']);
  const engine = parseEngine(value['engine']);
  if (!platform.ok || !outputDir.ok || !engine.ok) return undefined;
  return {
    type: 'opened',
    sessionId,
    target,
    headed,
    text,
    ...(platform.value === undefined ? {} : { platform: platform.value }),
    ...(engine.value === undefined ? {} : { engine: engine.value }),
    ...(outputDir.value === undefined ? {} : { outputDir: outputDir.value }),
  };
}

function parseSessionsReply(value: unknown): SessionsReplyWire | undefined {
  if (!isRecord(value) || value['type'] !== 'sessions') return undefined;
  const scope = value['scope'];
  const rawSessions = value['sessions'];
  if (typeof scope !== 'string' || !Array.isArray(rawSessions)) return undefined;
  const sessions: SessionInfoWire[] = [];
  for (const entry of rawSessions) {
    const parsed = parseSessionInfo(entry);
    if (parsed === undefined) return undefined;
    sessions.push(parsed);
  }
  return { type: 'sessions', scope, sessions };
}

function parseCatalogReply(value: unknown): CatalogReplyWire | undefined {
  if (!isRecord(value) || value['type'] !== 'catalog') return undefined;
  const catalog = parseCatalog(value['catalog']);
  return catalog === undefined ? undefined : { type: 'catalog', catalog };
}

function parseCalledReply(value: unknown): CalledReplyWire | undefined {
  if (!isRecord(value) || value['type'] !== 'called') return undefined;
  const sessionId = value['sessionId'];
  const rawResult = value['result'];
  if (typeof sessionId !== 'string' || !isRecord(rawResult) || !Array.isArray(rawResult['content'])) return undefined;
  const outputDir = optionalString(value['outputDir']);
  const errorCode = optionalString(value['errorCode']);
  const rawCategory = value['errorCategory'];
  if (!outputDir.ok || !errorCode.ok) return undefined;
  if (rawCategory !== undefined && !isErrorCategory(rawCategory)) return undefined;
  const isError = optionalBoolean(rawResult['isError']);
  if (!isError.ok) return undefined;
  const content: SessionContentPart[] = [];
  for (const part of rawResult['content']) {
    const parsed = parseContentPart(part);
    if (parsed === undefined) return undefined;
    content.push(parsed);
  }
  return {
    type: 'called',
    sessionId,
    ...(outputDir.value === undefined ? {} : { outputDir: outputDir.value }),
    ...(errorCode.value === undefined ? {} : { errorCode: errorCode.value }),
    ...(rawCategory === undefined ? {} : { errorCategory: rawCategory }),
    result: { content, ...(isError.value === undefined ? {} : { isError: isError.value }) },
  };
}

function parseClosedReply(value: unknown): ClosedReplyWire | undefined {
  if (!isRecord(value) || value['type'] !== 'closed') return undefined;
  const closed = value['closed'];
  const text = value['text'];
  if (typeof closed !== 'boolean' || typeof text !== 'string') return undefined;
  return { type: 'closed', closed, text };
}

function parseAnyReply(value: unknown): DaemonReply | undefined {
  if (!isRecord(value)) return undefined;
  switch (value['type']) {
    case 'accepted':
      return { type: 'accepted' };
    case 'notice': {
      const level = value['level'];
      const message = value['message'];
      if (!isNoticeLevel(level) || typeof message !== 'string') return undefined;
      return { type: 'notice', level, message };
    }
    case 'opened':
      return parseOpenedReply(value);
    case 'sessions':
      return parseSessionsReply(value);
    case 'catalog':
      return parseCatalogReply(value);
    case 'called':
      return parseCalledReply(value);
    case 'closed':
      return parseClosedReply(value);
    case 'error': {
      const category = value['category'];
      const code = value['code'];
      const message = value['message'];
      const stopping = optionalBoolean(value['stopping']);
      if (!isErrorCategory(category) || typeof code !== 'string' || typeof message !== 'string' || !stopping.ok) return undefined;
      return { type: 'error', category, code, message, ...(stopping.value === undefined ? {} : { stopping: stopping.value }) };
    }
    default:
      return undefined;
  }
}

function parserOf<T>(parse: (value: unknown) => T | undefined): LineParser<T> {
  return {
    safeParse(value: unknown) {
      const data = parse(value);
      return data === undefined ? { success: false } : { success: true, data };
    },
  };
}

export const ClientEnvelope: LineParser<ClientEnvelope> = parserOf((value) => {
  if (!isRecord(value)) return undefined;
  const protocol = value['protocol'];
  const version = value['version'];
  const token = value['token'];
  if (typeof protocol !== 'number' || !Number.isSafeInteger(protocol) || protocol <= 0) return undefined;
  if (!isNonEmptyString(version) || !isNonEmptyString(token)) return undefined;
  const request = parseDaemonRequest(value['request']);
  return request === undefined ? undefined : { protocol, version, token, request };
});

export const DaemonReply: LineParser<DaemonReply> = parserOf(parseAnyReply);

export const REPLY_SCHEMAS: { readonly [K in RequestKind]: LineParser<DaemonReplyMap[K]> } = {
  open: parserOf(parseOpenedReply),
  list: parserOf(parseSessionsReply),
  tools: parserOf(parseCatalogReply),
  call: parserOf(parseCalledReply),
  close: parserOf(parseClosedReply),
};
