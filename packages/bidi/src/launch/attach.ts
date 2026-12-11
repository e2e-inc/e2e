/**
 * Attaches to a Chromium that runs elsewhere (a hosted browser a provider
 * leased, or one `connect` names) over its DevTools endpoint: the
 * chromium-bidi mapper connects to it in a child process, as it does for a
 * browser the engine launched, and the engine speaks BiDi to the mapper.
 * Closing detaches: the browser keeps running, and whoever started it ends
 * it (a provider's `release`, or the host).
 */

import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EngineError, raceAbort, withTimeout, type CdpTarget } from '@e2e-dev/core/engine';
import { cdpSend } from '../cdp.ts';
import { BidiConnection, type BidiTransport } from '../protocol/connection.ts';
import { ReconnectingTransport, type BidiLink } from '../protocol/reconnect.ts';
import { redactUrl } from '../protocol/socket.ts';
import { chromiumMapper, killTree, type LaunchedBrowser } from './launch.ts';

/** The capabilities every session asks for, as a launched browser's does. */
const CAPABILITIES = { alwaysMatch: { acceptInsecureCerts: false, unhandledPromptBehavior: { default: 'ignore', file: 'dismiss' } } };

export interface AttachOptions {
  /** The endpoint to attach to, with its handshake headers. */
  readonly target: CdpTarget;
  /**
   * Where to attach again after the link drops mid-attempt: the same
   * browser, whose tabs the handle still holds. Without it a dropped link
   * ends the browser for the engine, and the next handle attaches anew.
   */
  readonly reconnect?: ((signal: AbortSignal) => Promise<CdpTarget>) | undefined;
  /** Optional stable identifier for the underlying browser instance (for example, a provider lease id). */
  readonly instanceId?: string | undefined;
  /** Names the endpoint's source in messages: `connect.cdpEndpoint`, `browser provider "kernel"`. */
  readonly source: string;
  /** How long the attach, start to an open session, may take. */
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

function connectFailed(text: string, cause?: unknown): EngineError {
  return new EngineError('ENGINE_FAILURE', `browser connect failed: ${text}`, { retryable: false, ...(cause === undefined ? {} : { cause }) });
}

/**
 * The DevTools WebSocket URL of `target`: a `ws:` or `wss:` endpoint as it
 * is, and an `http:` or `https:` one through its `/json/version`, as
 * Chromium serves it, asked with the same headers. Only the path of the
 * `webSocketDebuggerUrl` it names is taken, on the endpoint's own host and
 * port (`wss:` for `https:`): the handshake carries the same headers, which
 * a response must not send to another origin, and Chromium behind a proxy
 * names its own address there (`ws://localhost:9222/...`). For the same
 * reason a redirect is refused, not followed: fetch would send a custom
 * header such as `x-api-key` to wherever it points.
 */
function isLoopbackHost(hostname: string): boolean {
  const host = (hostname.endsWith('.') ? hostname.slice(0, -1) : hostname).toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '[::1]') return true;
  return /^127(\.\d{1,3}){3}$/.test(host);
}

async function webSocketUrl(target: CdpTarget, signal: AbortSignal): Promise<string> {
  let url: URL;
  try {
    url = new URL(target.endpoint);
  } catch {
    throw connectFailed('the CDP endpoint is not a URL');
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:' && url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw connectFailed(`the CDP endpoint ${redactUrl(target.endpoint)} is not a ws:, wss:, http:, or https: URL`);
  }
  const hasHeaders = target.headers !== undefined && Object.keys(target.headers).length > 0;
  const hasUserInfo = url.username !== '' || url.password !== '';
  if ((url.protocol === 'http:' || url.protocol === 'https:') && hasUserInfo) {
    throw connectFailed('the CDP endpoint URL must not contain a username or password; pass credentials through headers instead');
  }
  if ((url.protocol === 'http:' || url.protocol === 'ws:') && (hasHeaders || hasUserInfo) && !isLoopbackHost(url.hostname)) {
    throw connectFailed(
      `refusing to send CDP credentials over plaintext ${url.protocol} to non-loopback host ${url.hostname}; use https: or wss:`,
    );
  }
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return target.endpoint;
  const versionUrl = new URL(url);
  versionUrl.pathname = `${url.pathname.replace(/\/$/, '')}/json/version`;
  let body: unknown;
  try {
    const response = await fetch(versionUrl, { signal, redirect: 'manual', ...(target.headers === undefined ? {} : { headers: { ...target.headers } }) });
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`HTTP ${response.status} redirect, which the engine does not follow so the headers reach only the endpoint you configured; name the address it redirects to`);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await response.json();
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw connectFailed(`could not read ${redactUrl(versionUrl.href)}: ${cause instanceof Error ? cause.message : String(cause)}`, cause);
  }
  const debuggerUrl = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).webSocketDebuggerUrl : undefined;
  if (typeof debuggerUrl !== 'string' || debuggerUrl === '') throw connectFailed(`${redactUrl(versionUrl.href)} names no webSocketDebuggerUrl`);
  let named: URL;
  try {
    named = new URL(debuggerUrl);
  } catch {
    throw connectFailed(`${redactUrl(versionUrl.href)} names a webSocketDebuggerUrl that is not a URL`);
  }
  const socket = new URL(url);
  socket.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  socket.pathname = named.pathname;
  for (const key of new Set(named.searchParams.keys())) socket.searchParams.delete(key);
  for (const [key, value] of named.searchParams) socket.searchParams.append(key, value);
  socket.hash = '';
  return socket.href;
}

/** Sends one command on a transport with no connection on it yet and resolves with its result: the session's handshake. */
function handshake(transport: BidiTransport, timeoutMs: number, signal: AbortSignal): Promise<{ capabilities: { browserVersion?: string } }> {
  const answer = new Promise<{ capabilities: { browserVersion?: string } }>((resolve, reject) => {
    transport.onMessage((text) => {
      let message: { id?: unknown; type?: unknown; result?: unknown; error?: unknown; message?: unknown };
      try {
        // oxlint-disable-next-line e2e/no-unchecked-json -- a BiDi message; its fields are checked below
        message = JSON.parse(text) as typeof message;
      } catch {
        return;
      }
      if (message.id !== 0) return;
      if (message.type === 'error') reject(connectFailed(`the browser refused the BiDi session: ${String(message.error)}: ${String(message.message ?? '')}`));
      else resolve(message.result as { capabilities: { browserVersion?: string } });
    });
    transport.onClose((reason) => reject(connectFailed(reason ?? 'the mapper closed')));
    transport.send(JSON.stringify({ id: 0, method: 'session.new', params: { capabilities: CAPABILITIES } }));
  });
  return raceAbort(() => withTimeout(answer, timeoutMs, () => connectFailed(`no BiDi session within ${timeoutMs}ms`)), signal, 'browser connect');
}

/** One link to the browser at `target`: a mapper on its DevTools endpoint, with a BiDi session open. */
async function openLink(
  target: CdpTarget,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<BidiLink & { readonly child: ChildProcess; readonly version: string | undefined; readonly instanceId: string }> {
  const started = Date.now();
  const left = (): number => Math.max(1, timeoutMs - (Date.now() - started));
  const discovery = new AbortController();
  const discoverySignal = AbortSignal.any([signal, discovery.signal]);
  let url: string;
  try {
    url = await raceAbort(
      () => {
        const pending = webSocketUrl(target, discoverySignal);
        pending.catch(() => undefined);
        return withTimeout(pending, left(), () => {
          discovery.abort();
          return connectFailed(`the CDP endpoint did not answer within ${timeoutMs}ms`);
        });
      },
      signal,
      'browser connect',
    );
  } finally {
    discovery.abort();
  }
  let mapper: Awaited<ReturnType<typeof chromiumMapper>>;
  try {
    mapper = await chromiumMapper(url, left(), signal, target.headers);
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    throw connectFailed(cause instanceof Error ? cause.message : String(cause), cause);
  }
  const { child, transport } = mapper;
  try {
    const session = await handshake(transport, left(), signal);
    const parsedWs = new URL(url);
    return {
      child,
      transport,
      version: session.capabilities.browserVersion,
      instanceId: createHash('sha256').update(`${parsedWs.origin}${parsedWs.pathname}${parsedWs.search}`).digest('hex'),
      close: () => {
        transport.close();
        // The mapper exits once its stdin closes; one that does not is killed.
        const timer = setTimeout(() => killTree(child), 2_000);
        timer.unref();
        child.once('exit', () => clearTimeout(timer));
      },
    };
  } catch (cause) {
    killTree(child);
    throw cause;
  }
}

/** Attaches to the browser at `options.target` and opens a BiDi session on it. */
export async function attachBrowser(options: AttachOptions): Promise<LaunchedBrowser> {
  const first = await openLink(options.target, options.timeoutMs, options.signal);
  const links: (BidiLink & { readonly child: ChildProcess })[] = [first];
  let connection: BidiConnection;
  let reconnecting: ReconnectingTransport | undefined;
  let closed = false;
  let pendingReopen: Promise<void> | undefined;
  const { reconnect } = options;
  if (reconnect === undefined) {
    connection = new BidiConnection(first.transport);
  } else {
    reconnecting = new ReconnectingTransport(first, {
      reopen: (signal) => {
        const attempt = (async () => {
          if (closed || signal.aborted) throw new Error('the browser connection is closed');
          const target = await reconnect(signal);
          if (closed || signal.aborted) throw new Error('the browser connection is closed');
          const link = await openLink(target, options.timeoutMs, signal);
          if (closed || signal.aborted) {
            link.close();
            links.push(link);
            throw new Error('the browser connection is closed');
          }
          links.push(link);
          return link;
        })();
        const tracked = attempt.then(
          () => undefined,
          () => undefined,
        ).finally(() => {
          if (pendingReopen === tracked) pendingReopen = undefined;
        });
        pendingReopen = tracked;
        return attempt;
      },
      timeoutMs: options.timeoutMs,
      onDrop: (reason) => connection.rejectPending(reason),
    });
    connection = new BidiConnection(reconnecting);
  }
  let lost: string | undefined;
  connection.onClose((reason) => {
    lost ??= reason === undefined || reason === '' ? 'the BiDi connection closed' : reason;
  });
  const version = await chromiumVersion(connection, first.version);
  if (connection.closed) {
    first.close();
    throw connectFailed(`${lost ?? 'the BiDi connection closed'} (attached through ${options.source})`);
  }
  let closing: Promise<void> | undefined;
  return {
    name: 'chromium',
    version,
    instanceId: options.instanceId ?? first.instanceId,
    connection,
    get lostReason() {
      return lost === undefined ? undefined : `${lost} (attached through ${options.source})`;
    },
    get running() {
      return !connection.closed;
    },
    close: () => {
      closing ??= (async () => {
        closed = true;
        connection.close();
        if (reconnecting !== undefined) {
          await withTimeout(reconnecting.settled(), 3_000, () => new Error('the reconnect did not stop')).catch(() => undefined);
        }
        const inFlight = pendingReopen;
        if (inFlight !== undefined) {
          await withTimeout(inFlight, 3_000, () => new Error('the pending reopen did not stop')).catch(() => undefined);
        }
        // Detaching never closes the browser: each mapper ends, and the browser stays for whoever started it.
        await Promise.all(
          links.map((link) =>
            withTimeout(
              new Promise<void>((resolve) => {
                if (link.child.exitCode !== null || link.child.signalCode !== null) resolve();
                else link.child.once('exit', () => resolve());
              }),
              3_000,
              () => new Error('the mapper did not exit'),
            ).catch(() => killTree(link.child)),
          ),
        );
      })();
      return closing;
    },
  };
}

/**
 * The browser's version as Chromium reports it (`Chrome/158.0.8127.107`),
 * asked over the mapper's CDP passthrough, since the session's
 * `browserVersion` names a build revision; that when the browser does not say.
 */
async function chromiumVersion(connection: BidiConnection, reported: string | undefined): Promise<string> {
  try {
    const result = await withTimeout(
      cdpSend(connection, undefined, 'Browser.getVersion', {}, 'Browser.getVersion requires Chromium'),
      2_000,
      () => new Error('no answer'),
    );
    const product = typeof result === 'object' && result !== null ? (result as { product?: unknown }).product : undefined;
    const match = typeof product === 'string' ? /\/(\d[\w.]*)$/.exec(product) : null;
    return match?.[1] ?? reported ?? 'unknown';
  } catch {
    return reported ?? 'unknown';
  }
}
