/**
 * Compile-time assertions on `defineEngine` inference. Never executed: `tsc`
 * (the package `typecheck` script) is the test, and every `@ts-expect-error`
 * below must stay necessary.
 */

import { launch, prepare, type App, type Context } from '../../src/core/index.ts';
import { defineEngine, type Engine, type EngineCall, type ContextBase, type EngineExtensionOf } from '../../src/engine/index.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;

type InstallExtension = EngineExtensionOf<ContextBase & { app: App & { install(): Promise<void> } }>;
// @ts-expect-error An engine advertising install must supply it.
const incomplete: InstallExtension = { app: {} };
// @ts-expect-error An engine advertising install cannot omit the app extension.
const missing: InstallExtension = {};
type PrintScreen = ContextBase['screen'] & { print(): Promise<void> };
type PrintExtension = EngineExtensionOf<ContextBase & { screen: PrintScreen }>;
// @ts-expect-error An engine advertising print must provide a screen extension.
const missingScreen: PrintExtension = {};
// @ts-expect-error The extension must supply print on every screen.
const wrongScreen: PrintExtension = { screen: () => ({}) };
type CustomKeyboard = PrintScreen['keyboard'] & { eject(): Promise<void> };
// @ts-expect-error An engine advertising extra keys must implement its keyboard hook.
const missingKeys: EngineExtensionOf<ContextBase & { screen: PrintScreen & { keyboard: CustomKeyboard } }> = { screen: () => ({ print: async () => undefined }) };
// @ts-expect-error Optional metadata fields still require a metadata object.
const missingMetadata: EngineExtensionOf<ContextBase & { metadata: { version?: string } }> = {};
void [missingMetadata, incomplete, missing, missingScreen, wrongScreen, missingKeys];

// @ts-expect-error A declared context extension needs a runtime.
defineEngine<undefined, 'printer', PrintExtension>({ name: 'printer', version: '1', platform: 'printer' });
defineEngine<undefined, 'printer', PrintExtension>({
  name: 'printer', version: '1', platform: 'printer',
  // @ts-expect-error Handles must supply the declared extension.
  start: async () => ({ open: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
});

interface Lease {
  readonly endpoint: string;
}

// `prepare` present: `Resource` comes from its `resources`, `Extension` from what the opened handle's `extend` returns.
const prepared = defineEngine({
  name: 'typed',
  version: '1.0.0',
  platform: 'web',
  prepare: async (): Promise<{ readonly resources: readonly Lease[] }> => ({ resources: [{ endpoint: 'ws://lease' }] }),
  async start({ resource }) {
    assertType<Equal<typeof resource, Lease | undefined>>();
    return {
      open: async () => ({
        async back(call: EngineCall) {
          assertType<Equal<typeof call, EngineCall>>();
        },
        extend: () => ({ context: { pageName: (): string => 'p' } }),
        dispose: async () => undefined,
      }),
      dispose: async () => undefined,
    };
  },
});
assertType<Equal<typeof prepared, Engine<Lease, 'web', { context: { pageName: () => string } }>>>();

// `prepare` omitted: there is no resource entry to read.
const bare = defineEngine({
  name: 'bare',
  version: '1.0.0',
  platform: 'ios',
  async start({ resource }) {
    assertType<Equal<typeof resource, undefined>>();
    return { open: async () => ({ openApp: async () => undefined, dispose: async () => undefined }), dispose: async () => undefined };
  },
});
assertType<Equal<typeof bare, Engine<undefined, 'ios'>>>();

// Any engine is an erased `Engine`, as a target's `engine` holds it.
const erased: readonly Engine[] = [prepared, bare];
void erased;

const browserEngine = defineEngine({
  name: 'webContext',
  version: '1.0.0',
  platform: 'web',
  start: async () => ({
    open: async () => ({
      extend: () => ({ context: { title: (): string => 't', other: 1 }, metadata: { browser: 'toy' } }),
      dispose: async () => undefined,
    }),
    dispose: async () => undefined,
  }),
});

// `launch` types the context it opens with the members the engine adds, flat, its platform, and its metadata.
export async function launched(): Promise<void> {
  const context = await launch(prepared);
  assertType<Equal<typeof context, Context<typeof prepared>>>();
  const plain: Context = context;
  // @ts-expect-error only a prepared engine can open more clients
  await plain.create();
  // @ts-expect-error a program has no saved test session
  await launch(prepared, { name: 'reviewer', session: 'signed-in' });
  // @ts-expect-error a program runs without a target
  void plain.target;
  assertType<Equal<ReturnType<typeof context.pageName>, string>>();
  assertType<Equal<typeof context.platform, 'web'>>();
  // @ts-expect-error: the engine adds no such member
  context.missing();
  await using shared = prepare(prepared);
  const sibling = await launch(shared, { storage: await plain.storage.get() });
  assertType<Equal<ReturnType<typeof sibling.pageName>, string>>();
  const webContext = await launch(browserEngine);
  assertType<Equal<ReturnType<typeof webContext.title>, string>>();
  assertType<Equal<typeof webContext.metadata.browser, string>>();
  // @ts-expect-error: browser is a metadata field
  void webContext.browser;
  // @ts-expect-error: a launched context has no test-only name
  void webContext.name;
  await webContext.app.open();
  // @ts-expect-error: restart is an option on app.open()
  await webContext.app.restart();
  await webContext.screen.navigate('/');
  await webContext.storage.clear();
  await webContext.app.close();
  await webContext.close();
}

defineEngine({
  name: 'broken',
  version: '1.0.0',
  platform: 'web',
  // @ts-expect-error: a handle's operation takes no handle, so `EngineCall` is its only parameter
  start: async () => ({
    open: async () => ({ back: async (_handle: string, _call: EngineCall) => undefined, dispose: async () => undefined }),
    dispose: async () => undefined,
  }),
});

defineEngine({
  name: 'contract1',
  version: '1.0.0',
  platform: 'web',
  start: async () => ({ open: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
  // @ts-expect-error: operations are members of the handle `runtime.open()` returns, not of the engine
  back: async () => undefined,
});
