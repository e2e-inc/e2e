/**
 * The `chromium-bidi` mapper in a process of its own: connects to the CDP
 * WebSocket URL named on its command line and speaks BiDi over stdio, one
 * JSON message per line. The engine spawns it, as chromedriver hosts the
 * same mapper, so a fault inside the mapper (an unhandled CDP rejection when
 * a tab closes mid-attach) stays in this process instead of failing the
 * test worker. It exits when stdin closes or the CDP connection drops.
 */

import nodeModule from 'node:module';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { WebSocket } from 'ws';
import { openSocket, textOf } from '../protocol/socket.ts';

/** First line on stdout once the mapper serves, so the parent knows it can send. */
export const MAPPER_READY = '{"e2e":"ready"}';

/** The part of Bun's plugin API the mapper uses, so the package does not depend on Bun's types. */
type BunApi = {
  plugin(plugin: {
    readonly name: string;
    setup(build: {
      onResolve(
        options: { readonly filter: RegExp },
        resolve: (args: { readonly path: string; readonly importer: string }) => { readonly path: string } | undefined,
      ): void;
    }): void;
  }): void;
};

/** Bun's global, read only on Bun. */
declare const Bun: BunApi;

/**
 * FIXME: Loads `log-helper.ts` where chromium-bidi's `LogManager.js` imports
 * `./logHelper.js`, whose console formatter throws on a call whose arguments
 * do not match its specifiers (see that file). The module is ESM, so its
 * exports cannot be replaced once loaded: Node gets a resolve hook, and Bun,
 * which has no `registerHooks`, a plugin. Returns a check that throws when
 * `LogManager.js` loaded without that import, so a chromium-bidi release that
 * moves the formatter fails at start instead of dropping the fix. Remove
 * with `log-helper.ts`.
 */
function replaceLogHelper(): () => void {
  const manager = import.meta.resolve('chromium-bidi/out/Default/gen/src/bidiMapper/modules/log/LogManager.js');
  const fix = new URL(import.meta.url.endsWith('.ts') ? './log-helper.ts' : './log-helper.js', import.meta.url).href;
  let replaced = false;
  if (process.versions['bun'] === undefined) {
    nodeModule.registerHooks({
      resolve: (specifier, context, nextResolve) => {
        if (specifier !== './logHelper.js' || context.parentURL !== manager) return nextResolve(specifier, context);
        replaced = true;
        return { url: fix, shortCircuit: true };
      },
    });
  } else {
    const importer = fileURLToPath(manager);
    Bun.plugin({
      name: 'e2e-log-helper',
      setup: (build) => {
        build.onResolve({ filter: /^\.\/logHelper\.js$/ }, (args) => {
          if (args.importer !== importer) return undefined;
          replaced = true;
          return { path: fileURLToPath(fix) };
        });
      },
    });
  }

  return () => {
    if (!replaced) throw new Error(`chromium-bidi's ${manager} did not import ./logHelper.js, which log-helper.ts replaces`);
  };
}

/**
 * The rejection the mapper leaves unhandled when a tab closes while its
 * auto-attach is in flight; nothing waits on that call, so it is dropped.
 */
function isCloseRace(reason: unknown): boolean {
  return reason instanceof Error && reason.constructor.name === 'CloseError';
}

/**
 * `DisposableStack`, which the mapper constructs and Node 22 lacks: a stack
 * of cleanups run in reverse on `dispose`, once. Only `defer` and `dispose`,
 * the subset the pinned `chromium-bidi` calls; a mapper bump re-checks its
 * use. Installed only where the runtime has none.
 */
function installDisposableStack(): void {
  if ('DisposableStack' in globalThis) return;
  class DisposableStackPolyfill {
    #disposed = false;
    #cleanups: (() => void)[] = [];

    defer(onDispose: () => void): void {
      this.#cleanups.push(onDispose);
    }

    dispose(): void {
      if (this.#disposed) return;
      this.#disposed = true;
      for (const cleanup of this.#cleanups.toReversed()) {
        try {
          cleanup();
        } catch {
          // One cleanup's failure does not keep the others from running.
        }
      }
      this.#cleanups = [];
    }
  }
  Object.defineProperty(globalThis, 'DisposableStack', { value: DisposableStackPolyfill, writable: true, configurable: true });
}

/**
 * Hands the browser's messages on one task apiece, in order, and runs
 * `closed` after the last. The mapper is written for a tab, where each CDP
 * message arrives in a task of its own and what a message starts runs
 * before the next; `ws` emits every message of one network read in a row.
 */
function inTasks(socket: WebSocket, deliver: (message: string) => void, closed: (code: number, reason: string) => void): void {
  const waiting: (string | { readonly code: number; readonly reason: string })[] = [];
  const next = (): void => {
    const message = waiting.shift();
    if (message === undefined) return;
    if (waiting.length > 0) setImmediate(next);
    if (typeof message === 'string') deliver(message);
    else closed(message.code, message.reason);
  };
  const queue = (item: (typeof waiting)[number]): void => {
    if (waiting.push(item) === 1) setImmediate(next);
  };
  socket.on('message', (data) => queue(textOf(data)));
  socket.on('close', (code, reason) => queue({ code, reason: reason.toString('utf8') }));
}

/** Serves the CDP target at `cdpUrl` until the parent or the browser goes away. */
async function serve(cdpUrl: string): Promise<void> {
  installDisposableStack();
  const checkLogHelper = replaceLogHelper();
  process.on('unhandledRejection', (reason) => {
    if (isCloseRace(reason)) return;
    process.stderr.write(`chromium-bidi: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`);
    process.exit(1);
  });
  const lines = createInterface({ input: process.stdin });
  const queued: string[] = [];
  let toMapper: ((command: string) => void) | undefined;
  lines.on('line', (line) => {
    if (toMapper === undefined) queued.push(line);
    else toMapper(line);
  });
  lines.on('close', () => {
    process.stderr.write('chromium-bidi: the engine closed the BiDi connection\n');
    process.exit(0);
  });
  const [{ BidiServer }, { MapperCdpConnection }, socket] = await Promise.all([
    import('chromium-bidi/out/Default/gen/src/bidiMapper/BidiMapper.js'),
    import('chromium-bidi/out/Default/gen/src/cdp/CdpConnection.js'),
    openSocket(cdpUrl, new AbortController().signal),
  ]);
  checkLogHelper();
  socket.on('error', (cause) => {
    process.stderr.write(`chromium-bidi: the CDP connection failed: ${cause.message}\n`);
    process.exit(1);
  });
  let readCdp: (message: string) => void = () => undefined;
  // Set when the mapper closes the DevTools connection itself, with where it did, so the exit names the side that closed it.
  let closedBy: string | undefined;
  inTasks(socket, (message) => readCdp(message), (code, reason) => {
    const how = `(WebSocket close ${String(code)}${reason === '' ? '' : ` ${reason}`})`;
    process.stderr.write(closedBy === undefined ? `chromium-bidi: the browser closed its DevTools connection ${how}\n` : `chromium-bidi: the mapper closed the DevTools connection ${how}: ${closedBy}\n`);
    process.exit(0);
  });
  const cdpConnection = new MapperCdpConnection({
    setOnMessage: (handler) => {
      readCdp = (message) => void handler(message);
    },
    sendMessage: (message) => socket.send(message),
    close: () => {
      closedBy ??= (new Error('closed here').stack ?? '').split('\n').slice(1, 6).map((line) => line.trim()).join(' < ');
      socket.close();
    },
  });
  const browserClient = await cdpConnection.createBrowserSession();
  let deliver: (command: string) => void = () => undefined;
  await BidiServer.createAndStart(
    {
      setOnMessage: (handler) => {
        // oxlint-disable-next-line e2e/no-unchecked-json -- the parent's own serialized commands, parsed by the mapper's own parser
        deliver = (command) => void handler(JSON.parse(command) as never);
      },
      sendMessage: (message) => {
        process.stdout.write(`${JSON.stringify(message)}\n`);
      },
      close: () => undefined,
    },
    cdpConnection,
    browserClient,
    '',
  );
  toMapper = deliver;
  for (const line of queued.splice(0)) deliver(line);
  process.stdout.write(`${MAPPER_READY}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cdpUrl = process.argv[2];
  if (cdpUrl === undefined) {
    process.stderr.write('chromium-bidi: no CDP URL given\n');
    process.exit(2);
  }
  serve(cdpUrl).catch((cause: unknown) => {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  });
}
