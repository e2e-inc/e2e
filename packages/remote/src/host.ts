import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { ConfigurationError, type Engine } from '@e2e-dev/core/engine';
import { Quota, Run } from './run.ts';
import { appPathOf, unpackOptions, withAppPath } from './options.ts';
import { sweep } from './uploads.ts';
import { Cache } from './cache.ts';
import {
  afterHeader,
  connectionHeader,
  defaultLeaseMs,
  freedHeader,
  maxHoldMs,
  partBytes,
  packages,
  protocol,
  partsHeader,
  digestHeader,
  buildHeader,
  bearer,
  check,
  hello,
  requestBytes,
  secretProofs,
  decode,
  encode,
  failure,
  type Command,
  type Hello,
  type Ready,
} from './wire.ts';

export interface ServeEngineOptions {
  /**
   * The engine's factory, uncalled: `web`, `mobile`. Each run calls it with the
   * options its runner's config gave `remote()`. To fix or refuse an option on
   * this machine, pass a function that calls the factory with what you allow.
   *
   * A factory may carry `identity`, the name and version of every engine it
   * returns, as `web.identity` does. `GET /health` then reports the engine
   * before a first runner arrives.
   */
  engine: ((options: never) => Engine) & { readonly identity?: { readonly name: string; readonly version: string } };
  host?: string;
  port?: number;
  token: string;
  /**
   * This machine's project: where the engine finds what it installs (the
   * `electron` package, say) and what relative paths in the runner's options
   * and `app` resolve against. Defaults to the working directory.
   */
  projectRoot?: string;
  /** How long a runner can stay silent before the host frees its lease. At least 1000. */
  leaseMs?: number;
  /** Called when background cleanup after a lost runner fails. Defaults to writing a line to stderr. */
  onError?: (error: Error) => void;
}

const minTokenLength = 16;
const minLeaseMs = 1000;
const maxLeaseMs = 2147483647;

function loopback(name: string) {
  const bare = name.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  return bare === 'localhost' || bare === '::1' || /^(::ffff:)?127(\.\d{1,3}){3}$/.test(bare);
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.stack = `${this.name}: ${message}`;
  }
}

function parse(bytes: Buffer<ArrayBuffer>) {
  const boundary = bytes.indexOf(10);
  const body = bytes.subarray(0, boundary < 0 ? bytes.length : boundary).toString();
  return decode(body, (id, type, size) => {
    const start = boundary + 1 + Number(id);
    const invalidOffset = boundary < 0 || !Number.isSafeInteger(start) || start <= boundary;
    if (invalidOffset || !Number.isSafeInteger(size) || size < 0 || start + size > bytes.length) {
      throw new Error('Invalid binary request');
    }
    return new Blob([bytes.subarray(start, start + size)], { type });
  }) as Command;
}

export interface EngineHost {
  readonly endpoint: string;
  close(): Promise<void>;
}

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

/** Listen on loopback by default and lease the engine to one runner and its workers. */
export async function serveEngine({
  engine: factory,
  host = '127.0.0.1',
  port = 0,
  token,
  projectRoot = process.cwd(),
  leaseMs = defaultLeaseMs,
  onError,
}: ServeEngineOptions): Promise<EngineHost> {
  if (typeof token !== 'string' || token.length < minTokenLength) {
    throw new ConfigurationError('INVALID_CONFIG', `serveEngine() needs a token of at least ${minTokenLength} characters`);
  }
  if (typeof leaseMs !== 'number' || !(leaseMs >= minLeaseMs && leaseMs <= maxLeaseMs)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `serveEngine() needs a leaseMs between ${minLeaseMs} and ${maxLeaseMs}, got ${String(leaseMs)}`,
    );
  }
  const credential = digest(bearer(token));
  const versions = packages();
  let served = factory.identity && { name: factory.identity.name, version: factory.identity.version };
  const create = (options: unknown) => {
    const engine = (factory as (options?: unknown) => Engine)(options);
    served = { name: engine.name, version: engine.version };
    return engine;
  };
  await sweep();
  const holdMs = Math.floor(Math.min(maxHoldMs, leaseMs / 3));
  let local = false;
  const connections = new Map<string, Run>();
  const leases = new Map<Run, NodeJS.Timeout>();
  const cache = new Cache();
  const quota = new Quota();
  let active: string | undefined;
  let closed = false;
  let unclean = false;

  const hostId = randomUUID();

  interface Checkup {
    readonly value: Promise<unknown>;
    readonly gone: AbortController;
    waiting: number;
    timer?: NodeJS.Timeout;
  }
  const doctors = new Map<string, Checkup>();

  function attend(checkup: Checkup, left: AbortSignal) {
    checkup.waiting += 1;
    clearTimeout(checkup.timer);
    const leave = () => {
      checkup.waiting -= 1;
      if (checkup.waiting === 0) checkup.timer = setTimeout(() => checkup.gone.abort(), holdMs).unref();
    };
    if (left.aborted) leave();
    else left.addEventListener('abort', leave, { once: true });
    return checkup.value;
  }

  function vouch(engine: Engine, secrets: readonly string[] | undefined) {
    const unknown = secretProofs(engine, token).find(({ proof }) => !secrets?.includes(proof));
    if (unknown === undefined) return;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `The host's engine has a secret the runner does not know, ${unknown.name}, so the runner could not redact it. Give remote() the same value in its options`,
    );
  }

  function report(error: unknown) {
    const cause = failure(error);
    if (onError) {
      onError(cause);
      return;
    }
    process.stderr.write(`@e2e-dev/remote: cleanup failed after runner left: ${cause.message.replaceAll(token, '[redacted]')}\n`);
  }

  async function release(run: Run, timeoutMs?: number) {
    const budget =
      timeoutMs !== undefined && Number.isFinite(timeoutMs)
        ? Math.min(2147483647, Math.max(0, Math.ceil(timeoutMs)))
        : undefined;
    run.releasing = true;
    try {
      const workers = run.owner
        ? []
        : await Promise.allSettled(
            [...connections.values()]
              .filter((worker) => worker.owner === run)
              .map((worker) => release(worker, timeoutMs)),
          );
      await run.close(budget);
      const failed = workers.find((worker) => worker.status === 'rejected');
      if (failed) throw failed.reason;
    } catch (error) {
      unclean = true;
      throw error;
    } finally {
      if (connections.get(run.id) === run) connections.delete(run.id);
      clearTimeout(leases.get(run));
      leases.delete(run);
      if (!connections.size) {
        active = undefined;
        quota.reset();
      }
      const owner = run.owner;
      if (owner?.gone && !owner.releasing && ![...connections.values()].some((worker) => worker.owner === owner)) {
        await release(owner).catch((error: unknown) => {
          report(error);
        });
      }
    }
  }

  function renew(run: Run) {
    clearTimeout(leases.get(run));
    leases.set(run, setTimeout(() => expire(run), leaseMs).unref());
  }

  function expire(run: Run) {
    run.gone = true;
    if (run.releasing || [...connections.values()].some((worker) => worker.owner === run)) return;
    void release(run).catch((error: unknown) => {
      report(error);
    });
  }

  function answer(run: Run, res: ServerResponse) {
    res.setHeader('content-type', 'application/x-ndjson');
    res.end(run.batch());
  }

  async function binary(run: Run, id: string, req: IncomingMessage, res: ServerResponse) {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      res.writeHead(413, { connection: 'close' }).end();
      return;
    }
    req.resume();
    const { size, source } = run.take(id);
    const chunks = source[Symbol.asyncIterator]();
    const first = await chunks.next();
    if (size !== undefined) res.setHeader('content-length', size);
    await pipeline(async function* () {
      try {
        for (let chunk = first; !chunk.done; chunk = await chunks.next()) yield chunk.value;
      } finally {
        await chunks.return?.();
      }
    }, res);
  }

  async function open(path: string, body: string, res: ServerResponse, left: AbortSignal) {
    const client = decode(body) as Hello & {
      id: string;
      runId?: string;
      owner?: string;
      options?: unknown;
      headed: boolean;
      sendsBuild?: boolean;
      secrets?: readonly string[];
    };
    const unpack = () => (client.options === undefined ? undefined : unpackOptions(client.options));
    const busy = () => new Refusal(409, 'Remote host busy with another run');
    if (path === '/doctor') {
      const key = typeof client.id === 'string' ? client.id : undefined;
      const examine = async (gone: AbortSignal) => {
        if (active !== undefined) throw busy();
        const options = unpack();
        const notices: string[] = [];
        const withoutBuild = () => {
          try {
            return create(withAppPath(options, undefined));
          } catch {
            notices.push("The host skipped the engine's own checks: its app is the build this runner sends when a run starts");
            return undefined;
          }
        };
        const engine = client.sendsBuild ? withoutBuild() : create(options);
        if (!engine) {
          const named = create(options);
          check(named, client);
          vouch(named, client.secrets);
          return { host: hello(named), checks: [], notices };
        }
        check(engine, client);
        vouch(engine, client.secrets);
        const checks =
          (await engine.doctor?.({
            headed: client.headed,
            projectRoot,
            signal: gone,
            onEvent: (event) => notices.push(event.message),
          })) ?? [];
        return { host: hello(engine), checks, notices };
      };
      let checkup = key === undefined ? undefined : doctors.get(key);
      if (!checkup) {
        const gone = new AbortController();
        checkup = { value: examine(gone.signal), gone, waiting: 0 };
        if (key !== undefined) {
          doctors.set(key, checkup);
          checkup.value.catch(() => doctors.delete(key));
          for (const old of doctors.keys()) {
            if (doctors.size <= 16) break;
            doctors.delete(old);
          }
        }
      }
      res.end(encode({ value: await attend(checkup, left) }, token));
      return;
    }
    const owner = client.owner && connections.get(client.owner);
    const known = typeof client.id === 'string' ? connections.get(client.id) : undefined;
    const ready = (engine: Engine): Ready => ({ at: Date.now(), hostId, host: hello(engine), leaseMs, holdMs });
    if (known && !known.releasing) {
      check(known.engine, client);
      res.end(encode({ value: ready(known.engine) }, token));
      return;
    }
    if (left.aborted) return;
    if (client.owner !== undefined && (!owner || owner.owner || owner.releasing)) {
      throw new Error('Unknown remote provision');
    }
    if (active !== undefined && !owner && client.runId !== active) throw busy();
    const options = unpack();
    const engine = (owner || known || undefined)?.engine ?? create(options);
    check(engine, client);
    vouch(engine, client.secrets);
    if (typeof client.id !== 'string' || !/^[\w-]{16,64}$/.test(client.id)) throw new Error('Invalid lease id');
    const run = new Run(
      client.id,
      engine,
      owner || undefined,
      token,
      projectRoot,
      () => expire(run),
      cache,
      quota,
      appPathOf(options),
      (built) => {
        const next = create(withAppPath(options, built));
        check(next, client);
        vouch(next, client.secrets);
        return next;
      },
      (held) => release(held),
    );
    active ??= client.runId ?? run.id;
    connections.set(run.id, run);
    renew(run);
    res.end(encode({ value: ready(engine) }, token));
  }

  async function handlePart(run: Run, match: RegExpExecArray, method: string | undefined, bytes: Buffer) {
    const [, id = '', index, memory] = match;
    if (method === 'POST' && index !== undefined) await run.part(id, Number(index), bytes, Boolean(memory));
    else if (method === 'DELETE' && index === undefined && !memory) await run.forget(id);
    else throw new Error('Invalid remote method');
  }

  function healthBody() {
    return JSON.stringify({
      busy: active !== undefined,
      ...(unclean && { unclean: true }),
      protocol,
      ...versions,
      ...(served && { engine: served }),
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    if (local && !loopback((req.headers.host ?? '').replace(/:\d+$/, ''))) {
      throw new Refusal(
        403,
        'Remote host listens on a loopback address and serves only loopback names. Set host in serveEngine() to serve another, or have the proxy in front send a loopback Host header',
      );
    }
    if (req.method === 'GET' && req.url === '/health') {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' }).end(healthBody());
      return;
    }
    if (!timingSafeEqual(credential, digest(req.headers.authorization ?? ''))) {
      res.writeHead(401, { connection: 'close' }).end('Unauthorized');
      return;
    }
    const connection = connections.get(String(req.headers[connectionHeader]));
    if (connection) {
      connection.gone = false;
      renew(connection);
      const after = Number(req.headers[afterHeader]) || 0;
      connection.acknowledge(after, String(req.headers[freedHeader] ?? '').split(','));
    }
    const left = new AbortController();
    res.once('close', () => left.abort());
    const upload = connection && req.method === 'POST' && (req.url === '/upload' || req.url?.startsWith('/files/'));
    const deadline = upload ? undefined : setTimeout(() => req.destroy(), 300_000).unref();
    req.once('close', () => clearTimeout(deadline));
    req.setTimeout(60_000, () => req.destroy());
    req.once('end', () => {
      clearTimeout(deadline);
      req.socket.setTimeout(0);
    });
    if (connection && req.method === 'GET' && req.url?.startsWith('/binary/')) {
      await binary(connection, req.url.slice(8), req, res);
      return;
    }
    const sent = typeof req.headers[partsHeader] === 'string' ? req.headers[partsHeader] : undefined;
    const claimed = String(req.headers[digestHeader] ?? '');
    const build = () => decodeURIComponent(String(req.headers[buildHeader] ?? ''));
    if (upload) {
      if (!connection) throw new Error('Unknown remote run');
      if (req.url?.startsWith('/files/')) {
        const path = await connection.receiveFile(req.url.slice(7), req, sent, claimed);
        res.end(encode({ path }, token));
        return;
      }
      await connection.upload(req, sent, claimed, build());
      res.end('{}');
      return;
    }
    const part = /^\/part\/([^/]+)(?:\/(\d{1,5}))?(\?memory)?$/.exec(req.url ?? '');
    const limit = part ? partBytes : requestBytes;
    const chunks: Buffer[] = [];
    let bodySize = 0;
    for await (const piece of req.iterator({ destroyOnReturn: false })) {
      const chunk: unknown = piece;
      if (!Buffer.isBuffer(chunk)) throw new Error('Invalid remote request');
      bodySize += chunk.length;
      if (bodySize > limit) {
        res
          .writeHead(413, { connection: 'close' })
          .end(encode({ error: new Error(part ? 'Remote request part exceeds 512 KiB' : 'Remote request exceeds 16 MiB') }, token));
        return;
      }
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const boundary = bytes.indexOf(10);
    const body = bytes.subarray(0, boundary < 0 ? bytes.length : boundary).toString();
    const path = req.url ?? '';
    if (closed) throw new Refusal(410, 'Remote host closed');
    if (req.method === 'POST' && (path === '/doctor' || path === '/run')) {
      await open(path, body, res, left.signal);
      return;
    }
    const run = connection;
    if (!run || run.releasing) throw new Refusal(410, 'Unknown remote run');
    if (req.method === 'POST' && (path === '/poll' || path === '/poll?now')) {
      if (path === '/poll') await run.poll(holdMs, left.signal);
      answer(run, res);
      return;
    }
    if (part) {
      await handlePart(run, part, req.method, bytes);
      answer(run, res);
      return;
    }
    const have = /^\/have\/(?:upload|files\/([^/]+))$/.exec(path);
    if (have) {
      if (req.method !== 'POST') throw new Error('Invalid remote method');
      const held = have[1] === undefined ? await run.haveBuild(claimed, build()) : await run.haveFile(have[1], claimed);
      res.end(encode({ path: held }, token));
      return;
    }
    const command = sent === undefined ? parse(bytes) : await run.command(sent, parse);
    if (req.method === 'DELETE' && path === '/run') {
      await release(run, (command.options as { timeoutMs?: number })?.timeoutMs);
      res.end('{}');
      return;
    }
    const deletion = /^\/(session|runtime)\/[^/]+$/.test(path);
    if (req.method !== (deletion ? 'DELETE' : 'POST')) throw new Error('Invalid remote method');
    if (path === '/abort') {
      res.end(encode({ value: run.abort(command) }, token));
      return;
    }
    if (left.signal.aborted) return;
    const answered = run.submit(path, command);
    if (sent !== undefined) await run.consume(sent, command);
    await run.hold(command.message?.id ?? command.id, answered, holdMs, left.signal);
    answer(run, res);
  }

  const server = createServer(
    {
      requestTimeout: 0,
      headersTimeout: 5000,
      connectionsCheckingInterval: 1000,
      keepAliveTimeout: 80_000,
      keepAlive: true,
      keepAliveInitialDelay: 15_000,
    },
    (req, res) => {
      void route(req, res).catch((error: unknown) => {
        if (res.headersSent || res.destroyed) {
          res.destroy();
          return;
        }
        res.writeHead(error instanceof Refusal ? error.status : 400).end(encode({ error: failure(error) }, token));
      });
    },
  );
  server.listen(port, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing host address');
  local = loopback(address.address);
  const endpoint =
    'http://' + (address.family === 'IPv6' ? '[' + address.address + ']' : address.address) + ':' + address.port;
  return {
    endpoint,
    async close() {
      if (closed) return;
      closed = true;
      const stopped = once(server, 'close');
      server.close();
      const released = await Promise.allSettled([...connections.values()].filter((run) => !run.owner).map((run) => release(run)));
      server.closeAllConnections();
      await stopped;
      await cache.clear();
      const failed = released.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}
