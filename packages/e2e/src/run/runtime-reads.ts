/**
 * What a process uses at runtime, for the result cache (`resultCache`): a
 * test worker, or an app command the runner starts, notes each local
 * origin and pathname it requests and each port a server of it listens
 * on, and a test worker each env key it reads. The files it reads and the
 * modules it loads are the dependency analysis's. Installed only in a
 * child process of a run with the cache: the worker installs it before it
 * loads the config, and an app command preloads `runtime-reads-preload.ts`
 * through `NODE_OPTIONS`.
 *
 * Only builtins are imported here, since the app preloads this module. Nothing is read here
 * but the `package.json` that tells whether code that reads an env key is
 * e2e's own. A failure to note a use never changes what the call does.
 */

import { subscribe } from 'node:diagnostics_channel';
import fs from 'node:fs';
import type { ClientRequest } from 'node:http';
import module from 'node:module';
import net, { type Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';

/** The environment variable that names the directory an app command's preload writes its reads into. */
export const RUNTIME_READS_DIR_ENV = 'E2E_RUNTIME_READS_DIR';

/**
 * What a process used: a `request` notes a local URL the process requested,
 * without its hash, a `listen` the port a server of it listens on, and an
 * `env` the name of an env key a test worker read.
 */
type RuntimeReadKind = 'request' | 'listen' | 'env';

/** Installs and the repository, whose code is no project code. */
export const NOISE_SEGMENT = /(?:^|\/)(?:node_modules|\.git)(?:\/|$)/u;

/**
 * A host name that reaches this computer, as `URL` spells it: a loopback
 * one, an unspecified address, which a server on every interface answers,
 * or such an IPv4 address mapped to IPv6 (`[::ffff:7f00:1]`).
 */
export const LOOPBACK_HOST = /^(?:localhost|.*\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:(?:7f[\da-f]{2}:[\da-f]{1,4}|0:0)\])\.?$/iu;

/**
 * Whether `url` goes to the server of `origin`: its origin, or, for a
 * loopback host, any loopback name with the same scheme and port, as a
 * server that listens on the port may answer each of them.
 */
export function sameServer(url: URL, origin: string): boolean {
  const app = URL.parse(origin);
  return url.origin === origin || (app !== null && url.protocol === app.protocol && url.port === app.port && LOOPBACK_HOST.test(url.hostname) && LOOPBACK_HOST.test(app.hostname));
}

/** The file the runner makes in an app command's log directory, holding the origins of the run's apps as a JSON list, which the app removes once it fails to note a use. */
export const RUNTIME_READS_SENTINEL = 'observing';

/** Each `<kind>:<value>` this process noted. */
const noted = new Set<string>();

let installed = false;

/** Set once this process failed to install or to note a use, so what it noted is not all it used. */
let failed = false;

/** The directory of the e2e package that runs, by its real path: this module is two levels below it, in source and as built. */
let runner: string | undefined;

/** Whether each directory checked is in a package of e2e's own, by the walk's stop and directory. */
const ownPackages = new Map<string, boolean>();

/**
 * Whether `directory` is in a package of e2e's own, installed or linked
 * from another checkout, by the nearest `package.json` at or above it: the
 * e2e that runs, by its real directory, as a project's own package may be
 * named `e2e` as well, or an `@e2e-dev/` one, such as an engine. The walk
 * ends at `stop`, a project root with no `package.json` of its own: a
 * package above it holds the project but is not its code.
 */
export function isInOwnPackage(directory: string, stop?: string): boolean {
  const key = `${stop ?? ''}\0${directory}`;
  const known = ownPackages.get(key);

  if (known !== undefined) {
    return known;
  }

  const parent = path.dirname(directory);
  let own: boolean;

  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
    const name = typeof manifest === 'object' && manifest !== null && 'name' in manifest ? manifest.name : undefined;

    runner ??= fs.realpathSync.native(path.resolve(import.meta.dirname, '../..'));
    own = (typeof name === 'string' && name.startsWith('@e2e-dev/')) || fs.realpathSync.native(directory) === runner;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }

    own = parent !== directory && directory !== stop && isInOwnPackage(parent, stop);
  }

  ownPackages.set(key, own);
  return own;
}

/**
 * What a test worker noted so far: each `<kind>:<value>` sorted, or
 * undefined when this process was not observing or failed to note one. A
 * request or env key counts for every later test in the process, as the
 * top-level code of a module reads it only for the first test that loads
 * the module.
 */
export function notedReads(): string[] | undefined {
  return !installed || failed ? undefined : [...noted].toSorted();
}

/** What `observeReads` notes, and where each new use goes. */
type Observed = {
  /** Told of each new use; without one, as in a test worker, `notedReads` gives them. */
  readonly sink?: ((kind: RuntimeReadKind, file: string, at: number) => void) | undefined;
  /** Called once, on the first failure to install or to note a use. */
  readonly onFailure?: (() => void) | undefined;
  /** The project root and the Git checkout: with them, a test worker notes each env key the project reads. */
  readonly env?: { readonly root: string; readonly top: string } | undefined;
  /** The origins of the run's apps, whose requests are noted whatever their host; undefined when not known, which fails. */
  readonly origins: readonly string[] | undefined;
};

/**
 * Notes, once each, every origin and pathname the process requests of a
 * loopback host or of one of the run's apps, and every port a server of it
 * listens on, with what `observed` adds,
 * and tells its `sink` of each new one. Once per process. The first
 * failure to install or to note a use, a throwing `sink` included, calls
 * `onFailure` once and is never thrown, since the process must behave as
 * it would without this.
 */
export function observeReads({ sink, onFailure, env, origins }: Observed): void {
  if (installed) {
    return;
  }

  installed = true;

  const fail = (): void => {
    if (failed) {
      return;
    }

    failed = true;

    try {
      onFailure?.();
    } catch {
      // FIXME: `onFailure` is how the runner learns of a failure; one it
      // cannot report either must still leave the process as it was.
    }
  };

  try {
    install(sink, fail, env, origins ?? []);
  } catch {
    fail();
  }

  if (origins === undefined) {
    fail();
  }
}

/**
 * Calls `note` with the origin `request` goes to, as
 * `<protocol>//<host>:<port>`: its `host` is the name or address alone,
 * and the Host header may name another port than the one it connects to,
 * so the port is its socket's once it connects. One that never connects
 * reached no server, and counts as its Host header names it, as Node sets
 * it from the same options. A port that is not known, as a Unix socket's,
 * or a header without one or for another host, gives port 0, which no
 * server listens on: the runner keeps no pass that made such a request to
 * a loopback host.
 */
function connectedOrigin(request: ClientRequest, note: (origin: string) => void, fail: () => void): void {
  const host = request.host.includes(':') ? `[${request.host}]` : request.host;

  const named = (): string => {
    const header = request.getHeader('host');
    const parsed = typeof header === 'string' ? URL.parse(`${request.protocol}//${header}`) : null;

    return parsed !== null && parsed.port !== '' && parsed.hostname === URL.parse(`${request.protocol}//${host}`)?.hostname ? parsed.origin : `${request.protocol}//${host}:0`;
  };

  const tryNote = (origin: () => string): void => {
    try {
      note(origin());
    } catch {
      fail();
    }
  };

  const watch = (socket: Socket): void => {
    if (!socket.connecting) {
      tryNote(() => `${request.protocol}//${host}:${socket.remotePort ?? 0}`);
      return;
    }

    let connected = false;

    socket.once('connect', () => {
      connected = true;
      tryNote(() => `${request.protocol}//${host}:${socket.remotePort ?? 0}`);
    });

    socket.once('close', () => {
      if (!connected) {
        tryNote(named);
      }
    });
  };

  if (request.socket === null) {
    request.once('socket', watch);
  } else {
    watch(request.socket);
  }
}

/** `observeReads` once it is sure to install once, with `fail` for each failure to note a use. */
function install(sink: Observed['sink'], fail: () => void, env: Observed['env'], origins: readonly string[]): void {
  const record = (kind: RuntimeReadKind, value: string): void => {
    const key = `${kind}:${value}`;

    if (!noted.has(key)) {
      noted.add(key);
      sink?.(kind, value, Date.now());
    }
  };

  // Node fetch uses Undici. Other clients use http or https. Observe
  // each outgoing hop without replacing the client's request function.
  const outgoing = (message: unknown): void => {
    try {
      if (typeof message !== 'object' || message === null || !('request' in message)) {
        return;
      }

      const request = message.request;

      if (typeof request !== 'object' || request === null || !('path' in request) || typeof request.path !== 'string') {
        return;
      }

      const pathname = request.path;

      const note = (origin: string): void => {
        const url = URL.parse(pathname.startsWith('/') ? origin + pathname : pathname);

        if (url === null) {
          fail();
        } else if (LOOPBACK_HOST.test(url.hostname) || origins.includes(url.origin)) {
          record('request', `${url.origin}${url.pathname}${url.search}`);
        }
      };

      // A process that makes no HTTP request never loads `node:http`, which
      // takes as long to load as the rest of this module.
      if (!(request instanceof process.getBuiltinModule('node:http').ClientRequest)) {
        if ('origin' in request && typeof request.origin === 'string') {
          note(request.origin);
        }

        return;
      }

      connectedOrigin(request, note, fail);
    } catch {
      fail();
    }
  };

  subscribe('undici:request:create', outgoing);
  subscribe('http.client.request.start', outgoing);

  // A test worker notes each env key it reads, as a test may branch on
  // one; an app's env counts whole. Code that lists the env, by spreading
  // it, parsing it whole, or starting a child process, may use any key, so
  // the env counts whole for it: `env:*`. Neither is noted when e2e reads
  // or lists the env for itself, such as for a provider key or `CI`, or to
  // start a browser: the cache key holds what of the env decides how e2e
  // runs a test.
  if (env !== undefined) {
    const top = fs.realpathSync.native(env.top);
    const root = fs.realpathSync.native(env.root);
    // A module e2e loads once a test needs it, such as an engine's browser
    // driver, runs its top-level code with no frame of the code that
    // imported it on the stack, as `import()` runs it apart: a module first
    // resolved from e2e's own code, or from a module so loaded, is e2e's
    // own too, `loaded`, but for a project file, such as a test file e2e
    // loads.
    const kinds = new Map<string, 'own' | 'loaded' | 'project' | 'other'>();
    const resolved = new Set<string>();

    // Where the module `scriptName`, a path or a `file:` URL, sits: in a
    // package of e2e's own, among the modules e2e loaded, in the checkout
    // outside installs, or elsewhere.
    const kindOf = (scriptName: string): 'own' | 'loaded' | 'project' | 'other' => {
      let kind = kinds.get(scriptName);

      if (kind === undefined) {
        const absolute = scriptName.startsWith('file:') ? fileURLToPath(scriptName) : scriptName;
        const inCheckout = absolute.startsWith(`${top}${path.sep}`) && !NOISE_SEGMENT.test(path.relative(top, absolute).split(path.sep).join('/'));

        kind = isInOwnPackage(path.dirname(absolute), root) ? 'own' : inCheckout ? 'project' : 'other';
        kinds.set(scriptName, kind);
      }

      return kind;
    };

    if (typeof module.registerHooks === 'function') {
      module.registerHooks({
        resolve: (specifier, context, nextResolve) => {
          const found = nextResolve(specifier, context);

          try {
            if (context.parentURL !== undefined && found.url.startsWith('file:') && !resolved.has(found.url)) {
              resolved.add(found.url);

              if (['own', 'loaded'].includes(kindOf(context.parentURL)) && kindOf(found.url) === 'other') {
                kinds.set(found.url, 'loaded');
                kinds.set(fileURLToPath(found.url), 'loaded');
              }
            }
          } catch {
            fail();
          }

          return found;
        },
      });
    }

    // A use is e2e's own when the nearest frame in e2e or the project is
    // e2e's, as when e2e calls a package that reads a key, or when the stack
    // holds neither and a module e2e loaded is on it, as when that module's
    // own timer reads one: a test that calls such a package is charged.
    // When that is not known, it is the project's. The frames read are
    // those outside this module and Node, nearest first. The nearest few,
    // quicker to read, most often hold it, and past the nearest 30 only a
    // module e2e loaded is worth reading the whole stack for.
    const isOwn = (): boolean => {
      if (typeof util.getCallSites !== 'function') {
        return false;
      }

      for (const count of [8, 30, 200]) {
        const frames = util.getCallSites(count, { sourceMap: false });
        const stack = frames.filter(({ scriptName }) => scriptName !== frames[0]?.scriptName && scriptName !== '' && !scriptName.startsWith('node:')).map(({ scriptName }) => kindOf(scriptName));
        const whole = frames.length < count;
        const nearest = stack.find((kind) => kind === 'own' || kind === 'project');

        if (nearest !== undefined) {
          return nearest === 'own';
        }

        if (whole || (count === 30 && !stack.includes('loaded'))) {
          return whole && stack.includes('loaded');
        }
      }

      return false;
    };

    const noteKey = (key: string | symbol): void => {
      if (typeof key !== 'string' || noted.has(`env:${key}`)) {
        return;
      }

      try {
        if (!isOwn()) {
          record('env', key);
        }
      } catch {
        fail();
      }
    };

    process.env = new Proxy(process.env, {
      get: (target, key) => (noteKey(key), Reflect.get(target, key)),
      has: (target, key) => (noteKey(key), Reflect.has(target, key)),
      getOwnPropertyDescriptor: (target, key) => (noteKey(key), Reflect.getOwnPropertyDescriptor(target, key)),
      // Set on the env itself: through the proxy, the set would define the
      // key with a bare value, which the env refuses.
      set: (target, key, value) => Reflect.set(target, key, value),
      ownKeys: (target) => (noteKey('*'), Reflect.ownKeys(target)),
    });
  }

  // The runner keeps a pass only when a process it observed served the
  // app's port, so a server it did not start, or one that dropped the
  // preload, keeps none.
  const listen: unknown = Reflect.get(net.Server.prototype, 'listen');

  if (typeof listen !== 'function') {
    fail();
  } else {
    Reflect.set(net.Server.prototype, 'listen', function (this: unknown, ...args: unknown[]): unknown {
      if (this instanceof net.Server) {
        this.once('listening', () => {
          try {
            const address = this.address();

            if (typeof address === 'object' && address !== null) {
              record('listen', String(address.port));
            }
          } catch {
            fail();
          }
        });
      }

      return Reflect.apply(listen, this, args);
    });
  }
}
