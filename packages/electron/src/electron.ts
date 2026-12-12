/**
 * What an `electron()` target adds to `context`, flat: what a test asks of
 * the Electron app itself rather than of a control in a window. Each call
 * is recorded as a `context.<method>` step bounded by the action timeout
 * unless it says otherwise.
 */

import { types } from 'node:util';
import {
  ConfigurationError,
  expectable,
  isSecret,
  TestError,
  type EngineStepFactory,
  type Expectable,
} from '@e2e-dev/core/engine';
import { sendWheel, typeKeys } from './actions.ts';
import { hasKey, type MouseButton } from './cdp/input.ts';
import type { DialogHandler } from './dialogs.ts';
import { unsupported } from './errors.ts';
import { WindowConditions } from './expectation.ts';
import { holdsSecret, timeoutOption } from './fixture-arguments.ts';
import type { ElectronContextMembers, ElectronExpectation, ElectronExtension, ElectronLaunchOptions, ElectronMainModule, ElectronMetadata, ElectronPressOptions } from './fixtures.ts';
import { checkLaunchOptions } from './options.ts';
import { createScreenMembers } from './screen-members.ts';
import type { ElectronSurface } from './surface.ts';

/**
 * What an `electron()` target adds over a handle: the app's members flat on
 * `context`, its versions in `context.metadata`, and each screen's own
 * members. `step` records each call as a step of the attempt, within its
 * budget; a call that names no screen goes to the shown window.
 */
export function electronExtension(surface: ElectronSurface, step: EngineStepFactory): ElectronExtension {
  return {
    context: createMembers(surface, step),
    metadata: electronMetadata(surface),
    screen: (screen, _info, screenStep) => createScreenMembers(surface, screen, screenStep),
  };
}

/** `context.metadata` for one handle: the versions its last launch reported, else the installed binary's, read on each access. */
function electronMetadata(surface: ElectronSurface): ElectronMetadata {
  const fact = (name: string): string | undefined => {
    const value = surface.info()[name];
    return value === undefined || value === '' ? undefined : value;
  };
  return {
    get version() {
      return fact('electron');
    },
    get chromium() {
      return fact('chromium');
    },
  };
}

/** The window conditions every `context` over one surface shares, however many times the engine's `extend` builds one. */
const sharedConditions = new WeakMap<ElectronSurface, WindowConditions>();

function conditionsOf(surface: ElectronSurface): WindowConditions {
  let conditions = sharedConditions.get(surface);
  if (conditions === undefined) sharedConditions.set(surface, (conditions = new WindowConditions(surface)));
  return conditions;
}

/** The members flat on `context`, over one surface. */
function createMembers(surface: ElectronSurface, step: EngineStepFactory): ElectronContextMembers {
  const conditions = conditionsOf(surface);
  const mouseButton = (options: { readonly button?: MouseButton } | undefined): MouseButton => {
    const chosen = options?.button ?? 'left';
    if (chosen !== 'left' && chosen !== 'right' && chosen !== 'middle') throw new TestError('INVALID_ARGUMENT', "context.mouse takes { button: 'left' | 'right' | 'middle' }");
    return chosen;
  };
  const numbers = (call: string, ...values: readonly unknown[]): void => {
    if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TestError('INVALID_ARGUMENT', `context.mouse.${call} takes two numbers`);
  };
  const plainText = (value: unknown, method: string): string => {
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', `context.keyboard.${method} cannot take a secret: fill it into a field with locator.fill`);
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `context.keyboard.${method} takes a string`);
    return value;
  };
  const keyLabel = (key: unknown): string => String(key);
  const pressLabel = (key: unknown, options?: ElectronPressOptions): string => `${String(key)}${typeof options === 'object' && options !== null && options.native === true ? ' (native)' : ''}`;
  const charsLabel = (value: unknown): string => `${typeof value === 'string' ? [...value].length : 0} chars`;
  /** Typing with a delay between keys, which asks for time on top of the action. */
  const paced = (options?: { readonly delay?: number }): boolean => {
    const delay = options?.delay;
    return typeof delay === 'number' && Number.isFinite(delay) && delay > 0;
  };
  const holdKey = (direction: 'down' | 'up') =>
    step({ name: `context.keyboard.${direction}`, label: keyLabel }, async (call, key: string) => {
      const name = plainText(key, direction);
      if (!hasKey(name)) throw unsupported(`the keyboard has no key ${JSON.stringify(name)}: name a key such as "Shift" or "Enter", or a character of a US keyboard`);
      await surface.input(`keyboard.${direction}`, (window, budget) => budget.send(() => window.page.keyboard[direction](name)), call);
    });
  const triggerTimeout = (_trigger: unknown, options?: { readonly timeout?: number }): number | undefined => timeoutOption(options);
  const evaluate = step({ name: 'context.evaluate' }, async (call, fn: (electron: ElectronMainModule, arg: unknown) => unknown, arg: unknown) => {
    // A secret handle would reach the main process as its name and purpose, never its value: refused, as every JSON sink refuses one.
    if (holdsSecret(arg)) throw new ConfigurationError('POLICY_DENIED', 'context.evaluate cannot take a secret as its argument: resolve the value in the test and pass a string, or keep it out of the main process');
    return await surface.evaluate(fn, arg, call);
  });
  const members: Omit<ElectronContextMembers, keyof Expectable<ElectronExpectation>> = {
    waitForURL: step({ name: 'context.waitForURL', verifies: true, label: (url: string | RegExp) => String(url), timeout: (_url, options?: { readonly timeout?: number }) => timeoutOption(options) ?? 'assertion' }, (call, url: string | RegExp, options?: { readonly timeout?: number }) =>
      conditions.waitForURL(url, options, call),
    ),
    get userDataDir() {
      return surface.dataDirectory();
    },
    launch: step({ name: 'context.launch', timeout: (options?: ElectronLaunchOptions) => timeoutOption(options) ?? 'test' }, async (call, options?: ElectronLaunchOptions) => {
      // A secret would reach the app's command line or environment, where any process can read it.
      if (holdsSecret(options)) throw new ConfigurationError('POLICY_DENIED', 'context.launch() cannot take a secret in its arguments or variables');
      const extra = checkLaunchOptions(options, surface.root);
      await surface.launchWith(extra, call);
    }),
    keyboard: {
      press: step({ name: 'context.keyboard.press', label: pressLabel }, async (call, key: string, options?: ElectronPressOptions) => {
        const native = options?.native === undefined ? false : options.native;
        if (typeof native !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'context.keyboard.press({ native }) takes a boolean');
        const pressed = plainText(key, 'press');
        await (native ? surface.pressNativeKey(pressed, call) : surface.pressKey(pressed, call));
      }),
      down: holdKey('down'),
      up: holdKey('up'),
      type: step(
        // A delay per character can outlast the action timeout: paced typing gets the test's.
        { name: 'context.keyboard.type', label: (value: string) => charsLabel(value), timeout: (_value: string, options?: { readonly delay?: number }) => (paced(options) ? 'test' : 'action') },
        async (call, value: string, options?: { readonly delay?: number }) => {
          const delay = options?.delay ?? 0;
          if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) throw new TestError('INVALID_ARGUMENT', 'context.keyboard.type({ delay }) takes a number of milliseconds');
          const typed = plainText(value, 'type');
          await surface.input('keyboard.type', (window, budget) => typeKeys(window, typed, delay, budget), call);
        },
      ),
      insertText: step({ name: 'context.keyboard.insertText', label: charsLabel }, async (call, value: string) => {
        const inserted = plainText(value, 'insertText');
        await surface.input('keyboard.insertText', (window, budget) => budget.send(() => window.page.keyboard.insertText(inserted)), call);
      }),
    },
    mouse: {
      move: step({ name: 'context.mouse.move' }, async (call, x: number, y: number) => {
        numbers('move(x, y)', x, y);
        await surface.input('mouse.move', (window, budget) => budget.send(() => window.page.mouse.move(x, y)), call);
      }),
      down: step({ name: 'context.mouse.down' }, async (call, options?: { readonly button?: MouseButton }) => {
        const pressed = mouseButton(options);
        await surface.input('mouse.down', (window, budget) => budget.send(() => window.page.mouse.down(pressed)), call);
      }),
      up: step({ name: 'context.mouse.up' }, async (call, options?: { readonly button?: MouseButton }) => {
        const released = mouseButton(options);
        await surface.input('mouse.up', (window, budget) => budget.send(() => window.page.mouse.up(released)), call);
      }),
      wheel: step({ name: 'context.mouse.wheel' }, async (call, deltaX: number, deltaY: number) => {
        numbers('wheel(deltaX, deltaY)', deltaX, deltaY);
        await surface.input('mouse.wheel', (window, budget) => sendWheel(budget, window, deltaX, deltaY), call);
      }),
    },
    menu: {
      items: step({ name: 'context.menu.items' }, (call) => surface.menuItems(call)),
      click: step(
        { name: 'context.menu.click', label: (path: readonly (string | RegExp)[]) => (Array.isArray(path) ? path.map(String).join(' > ') : ''), timeout: (_path, options?: { readonly timeout?: number }) => timeoutOption(options) },
        async (call, path: readonly (string | RegExp)[], _options?: { readonly timeout?: number }) => {
          // `Array.from` reads a hole as undefined, which `every` would skip.
          if (!Array.isArray(path) || path.length === 0 || !Array.from(path).every(isPattern)) {
            throw new TestError('INVALID_ARGUMENT', "context.menu.click() takes the item's path from the menu bar down, a string or a RegExp per level: ['File', 'Save']");
          }
          await surface.clickMenu(path, call);
        },
      ),
    },
    evaluate: <R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg?: A): Promise<R> => evaluate(fn as (electron: ElectronMainModule, arg: unknown) => unknown, arg) as Promise<R>,
    waitForDownload: step({ name: 'context.waitForDownload', timeout: triggerTimeout }, async (call, trigger: () => Promise<void>, _options?: { readonly timeout?: number }) => {
      if (typeof trigger !== 'function') throw new TestError('INVALID_ARGUMENT', 'context.waitForDownload() takes the function that starts the download');
      const file = await surface.waitForDownload(trigger, call);
      return { path: file.path, absolutePath: file.path, suggestedFilename: file.suggestedFilename };
    }),
    // A step, so the harness records the registration as `context.onDialog`.
    onDialog: step({ name: 'context.onDialog' }, async (_call, handler: DialogHandler) => {
      if (handler !== 'accept' && handler !== 'dismiss' && typeof handler !== 'function') {
        throw new TestError('INVALID_ARGUMENT', "context.onDialog() takes 'accept', 'dismiss', or a function that answers the dialog");
      }
      const off = surface.onDialog(handler);
      return () => {
        off();
        return Promise.resolve();
      };
    }),
  };
  return expectable(members, () => conditions.expectation(step));
}

/**
 * Whether a value is a window matcher's title or url pattern: a string, or a
 * RegExp from any realm (`vm`, another frame), whose source and flags the
 * lookup reads.
 */
function isPattern(value: unknown): value is string | RegExp {
  return typeof value === 'string' || types.isRegExp(value);
}
