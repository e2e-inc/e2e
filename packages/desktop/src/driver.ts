/**
 * The native driver: the engine's Rust code (`crates/e2e-desktop-napi`), loaded into this
 * process through NAPI-RS. Each call that talks to another process runs on
 * a thread of its own and resolves with an envelope, `{ ok, data }` or
 * `{ ok, error }`; `call` bounds it by the operation's budget and signal and
 * translates a failure onto the engine error contract.
 *
 * | Driver result                                                 | Code                      |
 * | ------------------------------------------------------------- | ------------------------- |
 * | `STALE_REF`, `ELEMENT_NOT_FOUND`, sent nothing                | NODE_STALE (retryable)    |
 * | `APP_UNRESPONSIVE` that `details.retryable` says is safe to retry | NODE_STALE (retryable) |
 * | `ACTION_NOT_SUPPORTED`, `POLICY_DENIED`                       | UNSUPPORTED_CAPABILITY    |
 * | `APP_NOT_FOUND`, `WINDOW_NOT_FOUND`                           | INVALID_STATE             |
 * | `ACTION_FAILED`, `TIMEOUT`, sent nothing                      | NOT_ACTIONABLE            |
 * | `TIMEOUT` of a read                                           | OPERATION_TIMEOUT         |
 * | any failure of an input that may have been delivered          | ACTION_MAY_HAVE_COMMITTED |
 * | an input still running when the operation's budget ran out    | ACTION_MAY_HAVE_COMMITTED |
 * | a read still running when the operation's budget ran out      | OPERATION_TIMEOUT         |
 * | the operation's signal aborted                                | CANCELLED                 |
 * | anything else, `PERM_DENIED` included                         | ENGINE_FAILURE            |
 *
 * The driver states delivery on every failure (`disposition.delivery`), so
 * the line between "refused" and "may have committed" is its own, never a
 * guess from the error code. Text a fill types is an argument of a function
 * call in this process, which the driver hands to the app under test through
 * the Accessibility API: no helper process sees it.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import type * as native from './native.ts';
import type { Rect } from './nodes.ts';

export type { ActOptions, LaunchOptions, PointerTarget, PressOptions } from './native.ts';

type Native = typeof native;

/** How the driver says whether a call reached the app. */
interface Disposition {
  readonly delivery?: string;
}

/** The `error` of a failed envelope. */
export interface DriverError {
  readonly code: string;
  readonly message: string;
  readonly disposition?: Disposition;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** What a call resolves with. */
export type Envelope<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: DriverError };

/** One window of a process, as `listWindows` answers. */
export interface RawWindow {
  readonly id: string;
  readonly title?: string;
  /** The app's key window, or the window its focused sheet or alert is on. */
  readonly is_focused?: boolean;
  /** Focus is in a sheet or an alert on this window, not the window itself. */
  readonly sheet_focused?: boolean;
  /** A key naming that sheet: its window server id, else one for its accessibility element. */
  readonly sheet_id?: string;
  /** The app's main window, which an app in the background still names while none has focus. */
  readonly is_main?: boolean;
  /** On screen now: false for a minimized window, or one on another Space. */
  readonly visible?: boolean;
  /** False for a window accessibility cannot read. */
  readonly accessible?: boolean;
  /** True for a window in the Dock, whose controls accessibility still reads. */
  readonly minimized?: boolean;
  readonly pid?: number;
  readonly bounds?: Rect;
  /** A dialog macOS itself adds to the app's windows (Siri's, on macOS 27), which a test never means by default. */
  readonly system?: boolean;
}

/** The process a launch started. */
export interface Launched {
  readonly pid: number;
  readonly app: string;
  readonly bundle_id?: string;
  /** When the process started, in microseconds since the epoch, read as the driver claimed it. */
  readonly started?: number;
  /** The copies of the app that ran before the launch, which the launch never claims. */
  readonly running_before: readonly number[];
}

/**
 * What the driver can do: one function per native call, as the Rust code declares them. `native.ts` is written from
 * the crate by `pnpm build:native`, and CI fails when it is behind, so a call or an option the crate no longer takes
 * fails the typecheck where it is written in the call. TypeScript does not check an option that reaches a call through
 * a spread: give that object one of these types (`satisfies Partial<PressOptions>`), as `surface.ts` does.
 */
export type DesktopDriver = Native & {
  /** The version of the package the driver came from, or `checkout build` for one built into this package's directory. */
  readonly version: string;
};

/** The npm package that ships the driver built for each platform. */
const PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  'darwin-arm64': '@e2e-dev/desktop-darwin-arm64',
  'darwin-x64': '@e2e-dev/desktop-darwin-x64',
};

const ownRequire = createRequire(import.meta.url);

/**
 * Loads the driver built for this machine: a build in this package's
 * directory (`pnpm build:native` in a checkout), else the
 * platform package npm installed beside this one, which must be of this
 * package's version. Throws `UNSUPPORTED_CAPABILITY` on a platform no
 * driver is built for, and `ENGINE_FAILURE` naming what is missing, or out
 * of date, on one that has a driver.
 */
export function loadNativeDriver(): DesktopDriver {
  const platform = `${process.platform}-${process.arch}`;
  const packageName = PLATFORM_PACKAGES[platform];
  if (packageName === undefined) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `@e2e-dev/desktop has no native driver for ${process.platform} on ${process.arch}: it drives macOS apps only`, { retryable: false });
  }
  const root = path.join(import.meta.dirname, '..');
  // The crate's sources ship in no package: they are there only in a checkout (crates/ at the repository's root), which
  // builds its own driver into this package's directory.
  const workspace = path.join(root, '..', '..');
  const crate = path.join(workspace, 'crates', 'e2e-desktop-napi');
  const checkout = existsSync(path.join(crate, 'Cargo.toml'));
  const build = path.join(root, `desktop.${platform}.node`);
  const failures: string[] = [];
  // A build in the package directory exists only in a checkout (the package ships `dist` alone), and is the one just built there:
  // a platform package placed by a canary build stays in the checkout, and must not hide it.
  if (existsSync(build)) {
    // An addon built before the sources last changed (a pull, a branch switch) would answer in its old shape, and fail
    // in the middle of a test rather than here.
    const changed = checkout ? newerSource(workspace, crate, statSync(build).mtimeMs) : undefined;
    if (changed !== undefined) {
      throw new EngineError('ENGINE_FAILURE', `the desktop engine's native driver ${build} is older than ${changed}; build it again with \`pnpm --filter @e2e-dev/desktop build:native\``, { retryable: false });
    }
    try {
      return { ...(ownRequire(build) as Native), version: 'checkout build' };
    } catch (cause) {
      failures.push(`${build}: ${(cause as Error).message.split('\n')[0] ?? ''}`);
    }
  }
  if (checkout) {
    throw new EngineError('ENGINE_FAILURE', `the desktop engine's native driver is not built in this checkout; build it with \`pnpm --filter @e2e-dev/desktop build:native\`${failures.length === 0 ? '' : ` (${failures.join('; ')})`}`, { retryable: false });
  }
  const own = (ownRequire('../package.json') as { version: string }).version;
  let version: string | undefined;
  try {
    version = (ownRequire(`${packageName}/package.json`) as { version: string }).version;
    // The engine and its driver change together, and npm installs the platform package at the engine's exact version:
    // another one is a lockfile or an override that pinned it apart, whose driver may not answer what this engine asks.
    if (version !== own) {
      failures.push(`${packageName} is ${version}, but @e2e-dev/desktop is ${own}; install ${packageName}@${own}`);
    } else {
      return { ...(ownRequire(packageName) as Native), version };
    }
  } catch (cause) {
    failures.push(`${packageName}: ${(cause as Error).message.split('\n')[0] ?? ''}`);
  }
  throw new EngineError(
    'ENGINE_FAILURE',
    `the desktop engine's native driver could not be loaded; install ${packageName}@${own}, which npm installs with @e2e-dev/desktop on this platform unless optional dependencies are left out (--omit=optional) (${failures.join('; ')})`,
    { retryable: false },
  );
}

/**
 * The first source of the driver changed after `since` (a modification time in ms), or `undefined`: the crate's
 * manifest, build script, and sources, and the workspace's manifest, lock file, and toolchain.
 */
function newerSource(workspace: string, crate: string, since: number): string | undefined {
  const files = [
    ...['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'].map((file) => path.join(workspace, file)),
    ...['Cargo.toml', 'build.rs'].map((file) => path.join(crate, file)),
    ...readdirSync(path.join(crate, 'src'), { recursive: true, encoding: 'utf8' }).map((file) => path.join(crate, 'src', file)),
  ];
  for (const file of files) {
    const stats = existsSync(file) ? statSync(file) : undefined;
    if (stats?.isFile() === true && stats.mtimeMs > since) return path.relative(workspace, file);
  }
  return undefined;
}

/** A failure the driver reported, before translation, for a caller that tries another way when nothing was sent. */
export class DriverFailure extends Error {
  readonly code: string;
  /** Whether the driver says nothing reached the app, so another way may be tried. */
  readonly notDelivered: boolean;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(failure: DriverError) {
    super(failure.message);
    this.name = 'DriverFailure';
    this.code = failure.code;
    this.notDelivered = failure.disposition?.delivery === 'not_delivered';
    this.details = failure.details ?? {};
  }

  /** The copies of the app a failed launch says ran before it; none when it names none. */
  get runningBefore(): readonly number[] {
    const before = this.details.running_before;
    return Array.isArray(before) ? before.filter((pid): pid is number => typeof pid === 'number') : [];
  }
}

/** The least time an input gets once started, however little budget was left: a click that lands is then not reported as cut off. A read gets exactly its budget. */
const MIN_INPUT_MS = 500;

/** One driver call to bound and translate. */
export interface DriverCall {
  /** Whether the call sends input to an app; decides how a cut-off or failed call is reported. */
  readonly input: boolean;
  readonly signal: AbortSignal;
  /** The call is given up once this budget is spent. */
  readonly timeoutMs: number;
  /** Names the call in an error message. */
  readonly label: string;
  /** Runs when the budget or the signal cuts the call off, to stop work the driver would otherwise go on with. */
  readonly onCutOff?: () => void;
}

/**
 * Runs one driver call and returns its `data`. A failure the envelope
 * reports is thrown as `DriverFailure`, untranslated, so a caller can try
 * another way when nothing was sent; `translate` turns it into the engine
 * contract. A call cut off by the budget or the signal keeps running on its
 * thread, and its answer is dropped: an input may still land, which is why
 * it is reported as one that may have committed. `onCutOff` then stops what
 * the driver can stop, such as any input an action had yet to send.
 */
export async function call<T>(start: () => Promise<Envelope<T>>, options: DriverCall): Promise<T> {
  if (options.signal.aborted) throw new EngineError('CANCELLED', `${options.label} was cancelled`, { retryable: false });
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const cutOff = new Promise<'timeout' | 'aborted'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), options.input ? Math.max(options.timeoutMs, MIN_INPUT_MS) : options.timeoutMs);
    onAbort = () => resolve('aborted');
    options.signal.addEventListener('abort', onAbort, { once: true });
  });
  let outcome: Envelope<T> | 'timeout' | 'aborted';
  try {
    outcome = await Promise.race([start(), cutOff]);
  } catch (cause) {
    throw new EngineError('ENGINE_FAILURE', `${options.label}: the native driver failed: ${(cause as Error).message}`, { retryable: false, cause });
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) options.signal.removeEventListener('abort', onAbort);
  }
  if (outcome === 'aborted' || outcome === 'timeout') options.onCutOff?.();
  if (outcome === 'aborted') throw new EngineError('CANCELLED', `${options.label} was cancelled`, { retryable: false });
  if (outcome === 'timeout') {
    throw options.input
      ? new EngineError('ACTION_MAY_HAVE_COMMITTED', `${options.label} timed out before the driver answered; its input may have reached the app`, { retryable: false })
      : new EngineError('OPERATION_TIMEOUT', `${options.label} timed out`, { retryable: false });
  }
  if (!outcome.ok) throw new DriverFailure(outcome.error);
  return outcome.data;
}

const STALE_CODES = new Set(['STALE_REF', 'ELEMENT_NOT_FOUND']);
const UNSUPPORTED_CODES = new Set(['ACTION_NOT_SUPPORTED', 'POLICY_DENIED']);
const GONE_CODES = new Set(['APP_NOT_FOUND', 'WINDOW_NOT_FOUND']);
const REFUSED_CODES = new Set(['ACTION_FAILED', 'TIMEOUT']);

/** The driver's own words for a step, which its messages start with, and the step a test wrote for each. */
const DRIVER_STEPS: Readonly<Record<string, string>> = {
  click: 'tap',
  'double click': 'double tap',
  'right click': 'secondary tap',
  'set value': 'fill',
};

/**
 * The driver's message, starting with `label`. A message the driver starts with its own word for that step ("set
 * value: ...") gets the label in place of the word, so the step is named once and as the test wrote it; any other
 * ("check for a sheet: ...") keeps its words after the label.
 */
function labeled(message: string, label: string): string {
  if (message.startsWith(`${label}: `)) return message;
  const own = Object.keys(DRIVER_STEPS).find((word) => DRIVER_STEPS[word] === label && message.startsWith(`${word}: `));
  return own === undefined ? `${label}: ${message}` : `${label}: ${message.slice(own.length + 2)}`;
}

/**
 * The engine error for a failure of `label`. An `EngineError` passes through.
 * `input` says whether the call sent input to the app: its failure is
 * `ACTION_MAY_HAVE_COMMITTED` unless the driver says nothing was sent.
 */
export function translate(cause: unknown, label: string, input: boolean): Error {
  if (!(cause instanceof DriverFailure)) return cause instanceof Error ? cause : new EngineError('ENGINE_FAILURE', `${label}: ${String(cause)}`, { retryable: false });
  const text = labeled(cause.message, label);
  if (input && !cause.notDelivered) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${text} (the input may have reached the app)`, { retryable: false, cause });
  if (STALE_CODES.has(cause.code)) return new EngineError('NODE_STALE', text, { retryable: true, cause });
  // A read the driver says is safe to try again (the app was busy): read again, as a stale one.
  if (cause.code === 'APP_UNRESPONSIVE' && cause.details.retryable === true) return new EngineError('NODE_STALE', text, { retryable: true, cause });
  if (UNSUPPORTED_CODES.has(cause.code)) return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false, cause });
  if (GONE_CODES.has(cause.code)) return new EngineError('INVALID_STATE', `${text}; open the app with app.open()`, { retryable: false, cause });
  // A read that ran out of time is a timeout; only an input that could not be delivered in time is not actionable.
  if (cause.code === 'TIMEOUT' && !input) return new EngineError('OPERATION_TIMEOUT', text, { retryable: false, cause });
  if (REFUSED_CODES.has(cause.code)) return new EngineError('NOT_ACTIONABLE', text, { retryable: false, cause });
  if (cause.code === 'PERM_DENIED') {
    return new EngineError('ENGINE_FAILURE', `${text}. Grant Accessibility (and Screen Recording, for screenshots) to the app that starts e2e, such as your terminal, then run again`, { retryable: false, cause });
  }
  return new EngineError('ENGINE_FAILURE', text, { retryable: false, cause });
}
