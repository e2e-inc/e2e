import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { ConfigurationError, type Engine, type EngineApp } from '@e2e-dev/core/engine';
import { requestBytes, Run } from './run.ts';
import { unpackOptions } from './options.ts';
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
  /** Lets a runner that sets `uploadApp` send its build of the app. */
  allowUploads?: boolean;
  /**
   * This machine's project: where the engine finds what it installs (the
   * `electron` package, say) and what relative paths in the runner's options
   * and `app` resolve against. Defaults to the working directory.
   */
  projectRoot?: string;
  /** How long a runner can stay silent before the host frees its lease. At least 1000. */
  leaseMs?: number;
}

/** Short enough to guess is no credential for a port that runs what it is sent. */
const minTokenLength = 16;
/** Below this a single reconnect, which backs off up to 500 ms, can outlast the lease. */
const minLeaseMs = 1000;
/** The longest delay a timer takes. */
const maxLeaseMs = 2147483647;

/** Whether `name`, a bound address or the host of a `Host` header, can only mean this machine. */
function loopback(name: string) {
  const bare = name.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  return bare === 'localhost' || bare === '::1' || /^(::ffff:)?127(\.\d{1,3}){3}$/.test(bare);
}

/** An answer with a status of its own, which a runner tells apart from an engine failure. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Read a command from a request's bytes: a line of JSON, then the attachments it refers to by offset. */
function parse(bytes: Buffer<ArrayBuffer>) {
  const boundary = bytes.indexOf(10);
  const body = bytes.subarray(0, boundary < 0 ? bytes.length : boundary).toString();
  return decode<Command>(body, (id, type, size) => {
    const start = boundary + 1 + Number(id);
    const invalidOffset = boundary < 0 || !Number.isSafeInteger(start) || start <= boundary;
    if (invalidOffset || !Number.isSafeInteger(size) || size < 0 || start + size > bytes.length) {
      throw new Error('Invalid binary request');
    }
    return new Blob([bytes.subarray(start, start + size)], { type });
  });
}

export interface EngineHost {
  readonly endpoint: string;
  close(): Promise<void>;
}

/** Compare fixed-size digests even when the supplied credential has a different length. */
function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

/** Listen on loopback by default and lease the engine to one runner and its workers. */
export async function serveEngine({
  engine: factory,
  host = '127.0.0.1',
  port = 0,
  token,
  allowUploads = false,
  projectRoot = process.cwd(),
  leaseMs = defaultLeaseMs,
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
  /**
   * The name and version of the engine this host serves. A factory that says
   * its own is believed before any runner arrives; one that says none, as a
   * function wrapped around a factory, is known by the first engine it makes.
   */
  let served = factory.identity && { name: factory.identity.name, version: factory.identity.version };
  /** The engine one runner is served with, created from the options its config gave. */
  const create = (options: unknown) => {
    const engine = (factory as (options?: unknown) => Engine)(options === undefined ? undefined : unpackOptions(options));
    served = { name: engine.name, version: engine.version };
    return engine;
  };
  await sweep();
  // A third of the lease at most, so a runner can lose two polls in a row and still be heard in time.
  const holdMs = Math.floor(Math.min(maxHoldMs, leaseMs / 3));
  /** Set once the address is known. A host on loopback serves no other name. */
  let local = false;
  const connections = new Map<string, Run>();
  const leases = new Map<Run, NodeJS.Timeout>();
  /** What runners sent this host, kept for as long as it serves so no run sends it again. */
  const cache = new Cache();
  let active: string | undefined;
  let closed = false;

  /** Keep the lease until every resource has been released. */
  async function release(run: Run, timeoutMs?: number) {
    const budget =
      timeoutMs !== undefined && Number.isFinite(timeoutMs)
        ? Math.min(2147483647, Math.max(0, Math.ceil(timeoutMs)))
        : undefined;
    run.releasing = true;
    try {
      if (!run.owner) {
        await Promise.allSettled(
          [...connections.values()]
            .filter((worker) => worker.owner === run)
            .map((worker) => release(worker, timeoutMs)),
        );
      }
      await run.close(budget);
    } finally {
      connections.delete(run.id);
      clearTimeout(leases.get(run));
      leases.delete(run);
      if (!connections.size) active = undefined;
      const owner = run.owner;
      if (owner?.gone && !owner.releasing && ![...connections.values()].some((worker) => worker.owner === owner)) {
        await release(owner);
      }
    }
  }

  /** Start the lease's term again. */
  function renew(run: Run) {
    clearTimeout(leases.get(run));
    leases.set(run, setTimeout(() => expire(run), leaseMs).unref());
  }

  /** Nobody asked about this lease for its whole term. Workers outlive their coordinator. */
  function expire(run: Run) {
    run.gone = true;
    if (run.releasing || [...connections.values()].some((worker) => worker.owner === run)) return;
    void release(run).catch(() => {});
  }

  /** Answer with everything the runner is missing. */
  function answer(run: Run, res: ServerResponse) {
    res.setHeader('content-type', 'application/x-ndjson');
    res.end(run.batch());
  }

  /** Send one attachment of `run`. */
  async function binary(run: Run, id: string, req: IncomingMessage, res: ServerResponse) {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      res.writeHead(413, { connection: 'close' }).end();
      return;
    }
    req.resume();
    const { size, source } = run.take(id);
    const chunks = source[Symbol.asyncIterator]();
    // A source that cannot be read fails here, while there is still a status to say so with.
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

  /** Check an engine's setup, or open a lease on it, for the runner that said hello in `body`. */
  async function open(path: string, body: string, res: ServerResponse, left: AbortSignal) {
    const client = decode<
      Hello & { id: string; runId?: string; owner?: string; parent?: string; options?: unknown; app: EngineApp; headed: boolean }
    >(body);
    const busy = () => new Refusal(409, 'Remote host busy with another run');
    if (path === '/doctor') {
      // A check may start what the engine drives, which the run in progress was promised alone.
      if (active !== undefined) throw busy();
      const engine = create(client.options);
      check(engine, client);
      const notices: string[] = [];
      const checks =
        (await engine.doctor?.({
          app: client.app,
          headed: client.headed,
          projectRoot,
          signal: left,
          onEvent: (event) => notices.push(event.message),
        })) ?? [];
      res.end(encode({ value: { host: hello(engine), checks, notices } }, token));
      return;
    }
    const owner = client.owner && connections.get(client.owner);
    const parent = client.parent && connections.get(client.parent);
    const known = typeof client.id === 'string' ? connections.get(client.id) : undefined;
    const ready = (engine: Engine): Ready => ({ at: Date.now(), uploads: allowUploads, host: hello(engine), leaseMs, holdMs });
    // The runner names its lease, so one whose answer was lost just asks again.
    if (known && !known.releasing) {
      check(known.engine, client);
      res.end(encode({ value: ready(known.engine) }, token));
      return;
    }
    if (left.aborted) return;
    if (client.owner !== undefined && (!owner || owner.owner || owner.releasing)) {
      throw new Error('Unknown remote provision');
    }
    const dedicated = parent && !parent.releasing;
    if (active !== undefined && !owner && !dedicated && client.runId !== active) throw busy();
    // Only a runner the host will serve has the factory called for it.
    // One engine per run: its workers and dedicated launches share what the factory closed over.
    const engine = (owner || parent || known || undefined)?.engine ?? create(client.options);
    check(engine, client);
    if (typeof client.id !== 'string' || !/^[\w-]{16,64}$/.test(client.id)) throw new Error('Invalid lease id');
    const run = new Run(client.id, engine, owner || undefined, token, allowUploads, projectRoot, () => expire(run), cache);
    active ??= client.runId ?? run.id;
    connections.set(run.id, run);
    renew(run);
    res.end(encode({ value: ready(engine) }, token));
  }

  /** Authenticate before reading any body, including on callback routes. */
  async function route(req: IncomingMessage, res: ServerResponse) {
    // A page in a browser on this machine can reach a loopback port under a name of its own (DNS rebinding).
    if (local && !loopback((req.headers.host ?? '').replace(/:\d+$/, ''))) {
      throw new Refusal(
        403,
        'Remote host listens on a loopback address and serves only loopback names. Set host in serveEngine() to serve another, or have the proxy in front send a loopback Host header',
      );
    }
    if (req.method === 'GET' && req.url === '/health') {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ busy: active !== undefined, protocol, ...versions, ...(served && { engine: served }) }));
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
    // Node's server-wide requestTimeout cannot exempt a streaming upload.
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
    // Names a body the runner sent ahead in parts, as a proxy in front may refuse a large one.
    const sent = typeof req.headers[partsHeader] === 'string' ? req.headers[partsHeader] : undefined;
    const claimed = String(req.headers[digestHeader] ?? '');
    /** The name the runner's build has in its project. */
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
    const part = /^\/part\/([^/]+)(?:\/(\d{1,5}))?$/.exec(req.url ?? '');
    const limit = part ? partBytes : requestBytes;
    const chunks: Buffer[] = [];
    let bodySize = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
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
      const [, id = '', index] = part;
      if (req.method === 'POST' && index !== undefined) await run.part(id, Number(index), bytes);
      else if (req.method === 'DELETE' && index === undefined) await run.forget(id);
      else throw new Error('Invalid remote method');
      answer(run, res);
      return;
    }
    // Whether the host has what the runner is about to send. A yes hands it to the run, and no body follows.
    const have = /^\/have\/(?:upload|files\/([^/]+))$/.exec(path);
    if (have) {
      if (req.method !== 'POST') throw new Error('Invalid remote method');
      const held = have[1] === undefined ? run.haveBuild(claimed, build()) : run.haveFile(have[1], claimed);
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
    // A runner that hung up either sends this again or gave up on it. Neither wants this copy to run.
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
      // Longer than a load balancer keeps an idle connection (60 s is common), so it never reuses one closed here.
      keepAliveTimeout: 80_000,
      keepAlive: true,
      keepAliveInitialDelay: 15_000,
    },
    (req, res) => {
      void route(req, res).catch((error) => {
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
      try {
        // Ending the leases answers every held request, which tells the runners at once.
        await Promise.all([...connections.values()].filter((run) => !run.owner).map((run) => release(run)));
      } finally {
        server.closeAllConnections();
        await stopped;
        await cache.clear();
      }
    },
  };
}
