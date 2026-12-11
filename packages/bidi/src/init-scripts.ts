/**
 * Init scripts: test code every document of a context runs after it is
 * created and before any of its own scripts, in every tab and frame, as
 * `@e2e-dev/web`'s `addInitScript` runs it (`packages/web/src/init-scripts.ts`).
 * The configured ones apply to every context; `context.addInitScript` adds
 * more for one context. Each one becomes a BiDi preload script on the
 * context's user context.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigurationError, TestError, validateJsonValue, type EngineDoctorCheck, type JsonValue } from '@e2e-dev/core/engine';
import { KEEP_NAMES_HELPER, pageFunctionSource } from './evaluation.ts';

/**
 * One init script: a string of JavaScript source, a `{ path }` to a file of
 * it relative to the project root, or a function serialized into the page,
 * which can close over nothing from the test process. String and `{ path }`
 * scripts run inside a function wrapper, so top-level `var` and `function`
 * declarations stay local instead of becoming globals (assign to `globalThis`
 * to expose them).
 */
export type BidiInitScript = string | { readonly path: string } | (() => unknown);

/** Refuses, at config load, a `bidi({ initScripts })` value that is not a list of scripts. */
export function validateInitScripts(scripts: unknown): asserts scripts is readonly BidiInitScript[] {
  if (!Array.isArray(scripts)) throw new ConfigurationError('INVALID_CONFIG', 'bidi({ initScripts }) must be an array of scripts');
  // Indexed, not `forEach`, so a hole in a sparse array is refused like `undefined`.
  for (let index = 0; index < scripts.length; index += 1) {
    assertInitScript(scripts[index], (problem) => new ConfigurationError('INVALID_CONFIG', `bidi({ initScripts })[${index}] ${problem}`));
  }
}

/** The configured `initScripts`, read into page source once per process and handed to each handle as the start of its own list. */
export class ConfiguredInitScripts {
  private sources: readonly string[] = [];

  constructor(private readonly scripts: readonly BidiInitScript[]) {}

  /** Reads every script, a `path` against the project root; a file that cannot be read is `INVALID_CONFIG`. */
  async load(projectRoot: string): Promise<void> {
    if (this.scripts.length === 0) return;
    this.sources = await Promise.all(
      this.scripts.map(async (script, index) => {
        try {
          return await initScriptSource(script, undefined, (file) => path.resolve(projectRoot, file));
        } catch (cause) {
          throw new ConfigurationError('INVALID_CONFIG', `bidi({ initScripts })[${index}] ${message(cause)}`, { cause });
        }
      }),
    );
  }

  /** The `init-scripts` check of `e2e doctor`: none without scripts, else whether every file reads. */
  async doctor(projectRoot: string): Promise<EngineDoctorCheck[]> {
    if (this.scripts.length === 0) return [];
    try {
      await this.load(projectRoot);
    } catch (cause) {
      return [{ id: 'init-scripts', status: 'fail', message: message(cause) }];
    }
    return [{ id: 'init-scripts', status: 'pass', message: `${String(this.scripts.length)} ${this.scripts.length === 1 ? 'script reads' : 'scripts read'}` }];
  }

  /** The configured scripts' page source, in order. */
  forAttempt(): readonly string[] {
    return this.sources;
  }
}

/**
 * Validates one script `context.addInitScript` was given and reads it into
 * page source, a `path` through `resolvePath`. Only a function takes an
 * argument, as in `@e2e-dev/web`.
 */
export async function testInitScriptSource(script: unknown, argument: { readonly arg: unknown } | undefined, resolvePath: (file: string) => string): Promise<string> {
  assertInitScript(script, (problem) => new TestError('INVALID_ARGUMENT', `context.addInitScript script ${problem}`));
  if (argument !== undefined && typeof script !== 'function') throw new TestError('INVALID_ARGUMENT', 'context.addInitScript takes an argument only with a function script');
  validateJsonValue(argument?.arg, 'addInitScript argument');
  try {
    return await initScriptSource(script, argument?.arg as JsonValue | undefined, resolvePath);
  } catch (cause) {
    throw new TestError('INVALID_ARGUMENT', `context.addInitScript ${message(cause)}`, { cause });
  }
}

/** The step label of a script: the file a `path` names, else its kind, never its source. */
export function initScriptLabel(script: unknown): string {
  if (typeof script === 'object' && script !== null && 'path' in script) return String(script.path);
  return typeof script === 'function' ? 'function' : 'source';
}

/**
 * The preload script that runs `source` in a document: a function declaration
 * whose body is the source, on lines of its own so a trailing line comment
 * (a file's `sourceURL`) closes before the brace. The source runs in a
 * function, so a top-level `var` or function declaration stays local to it:
 * assign to `globalThis` to share a value with the page.
 */
export function initScriptPreload(source: string): string {
  return `() => {\n${source}\n}`;
}

/** Throws what `fail` makes of the problem unless `script` is one init script. */
function assertInitScript(script: unknown, fail: (problem: string) => Error): asserts script is BidiInitScript {
  if (typeof script === 'string' || typeof script === 'function') return;
  if (typeof script !== 'object' || script === null || Array.isArray(script)) {
    const got = script === null ? 'null' : Array.isArray(script) ? 'an array' : typeof script;
    throw fail(`must be a string of source, a { path }, or a function, got ${got}`);
  }
  const unknown = Object.keys(script).filter((key) => key !== 'path');
  if (unknown.length > 0) throw fail(`takes only path, got ${unknown.join(', ')}`);
  if (!('path' in script) || typeof script.path !== 'string' || script.path === '') throw fail('path must be a non-empty string');
}

/**
 * The page source of one script. A function is called with its JSON argument,
 * beside the `__name` helper tsx's output needs; the argument is parsed in the
 * page, since an object literal would turn an own `__proto__` key into the
 * prototype. A file gets a `sourceURL`, so a stack trace in the page names it.
 */
async function initScriptSource(script: BidiInitScript, arg: JsonValue | undefined, resolvePath: (file: string) => string): Promise<string> {
  if (typeof script === 'string') return script;
  if (typeof script === 'function') {
    return `(() => {\n${KEEP_NAMES_HELPER}\n(${pageFunctionSource(script)}\n)(${arg === undefined ? '' : `JSON.parse(${JSON.stringify(JSON.stringify(arg))})`});\n})();`;
  }
  const file = resolvePath(script.path);
  try {
    return `${await readFile(file, 'utf8')}\n//# sourceURL=${file.replace(/[\r\n]/g, '')}`;
  } catch (cause) {
    throw new Error(`path cannot be read: ${file} (${(cause as NodeJS.ErrnoException).code ?? message(cause)})`, { cause });
  }
}

/** A failure's message. */
function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
