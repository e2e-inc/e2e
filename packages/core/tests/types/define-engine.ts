/**
 * Compile-time assertions on `defineEngine` inference. Never executed: `tsc`
 * (the package `typecheck` script) is the test, and every `@ts-expect-error`
 * below must stay necessary.
 */

import { launch, type Context } from '../../src/core/index.ts';
import { defineEngine, type EngineCall, type EngineExtension, type EngineHandle } from '../../src/engine/index.ts';
import type { engineExtension, engineSurfaceTypes } from '../../src/internal/brands.ts';
import type { App, Screen, WindowScreen } from '../../src/types.ts';
import type { EngineScreenOf } from '../../src/types/fixtures.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;

interface Lease {
  readonly endpoint: string;
}

// `prepare` present: `WorkerData` comes from its `workers`, `Extension` from what the opened handle's `extend` returns.
const prepared = defineEngine({
  name: 'typed',
  version: '1.0.0',
  platform: 'web',
  prepare: async (): Promise<{ readonly workers: readonly Lease[] }> => ({ workers: [{ endpoint: 'ws://lease' }] }),
  async start({ worker }) {
    assertType<Equal<typeof worker, Lease | undefined>>();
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
assertType<Equal<typeof prepared, EngineHandle<Lease, 'web', { context: { pageName: () => string } }>>>();

// `prepare` omitted: there is no worker entry to read.
const bare = defineEngine({
  name: 'bare',
  version: '1.0.0',
  platform: 'ios',
  async start({ worker }) {
    assertType<Equal<typeof worker, undefined>>();
    return { open: async () => ({ restart: async () => undefined, dispose: async () => undefined }), dispose: async () => undefined };
  },
});
assertType<Equal<typeof bare, EngineHandle<undefined, 'ios'>>>();

// Any engine is an erased `EngineHandle`, as a target's `engine` holds it.
const erased: readonly EngineHandle[] = [prepared, bare];
void erased;

const browserEngine = defineEngine({
  name: 'windowed',
  version: '1.0.0',
  platform: 'web',
  start: async () => ({
    open: async () => ({
      extend: () => ({
        context: { title: (): string => 't', other: 1 },
        metadata: { browser: 'toy' },
        screen: () => ({ frame: (): number => 1 }),
      }),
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
  await plain.create({ storage: await plain.storage.get() });
  // @ts-expect-error a program has no saved test session
  await plain.create({ name: 'reviewer', session: 'signed-in' });
  // @ts-expect-error a program runs without a target
  void plain.target;
  assertType<Equal<ReturnType<typeof context.pageName>, string>>();
  assertType<Equal<typeof context.platform, 'web'>>();
  // @ts-expect-error: the engine adds no such member
  context.missing();
  const sibling = await context.create();
  assertType<Equal<ReturnType<typeof sibling.pageName>, string>>();
  const windowed = await launch(browserEngine);
  assertType<Equal<ReturnType<typeof windowed.title>, string>>();
  assertType<Equal<typeof windowed.metadata.browser, string>>();
  // What `screen` returns is on each screen.
  assertType<Equal<ReturnType<typeof windowed.screen.frame>, number>>();
  // @ts-expect-error: the screen has no member the engine does not add
  void windowed.screen.other;
  // @ts-expect-error: there is no `browser` fixture: what a browser does is on the context
  void windowed.browser;
  // @ts-expect-error: a launched context has no test-only name
  void windowed.name;
  await windowed.app.open();
  await windowed.storage.clear();
  await windowed.close();
}

// An extension type that spells its optional `screen` with `| undefined`, as under `exactOptionalPropertyTypes`, still types each screen's members,
// each one optional: a handle may leave `screen` out, and its screens then have none of them.
interface LooseScreenEngine {
  readonly [engineExtension]?: {
    readonly screen?: ((screen: Screen) => { frame(): number }) | undefined;
    readonly [engineSurfaceTypes]?: { readonly windowed: true; readonly app: App };
  };
}
assertType<Equal<EngineScreenOf<LooseScreenEngine>, WindowScreen & Partial<{ frame(): number }>>>();

// An extension whose screens must have a member cannot leave out the `screen` that adds it.
type FramedExtension = EngineExtension<{}, {}, { frame(): number }, true>;
// @ts-expect-error: `screen` adds `frame`, which every screen must have
void ({ context: {} } satisfies FramedExtension);
void ({ screen: () => ({ frame: () => 1 }) } satisfies FramedExtension);
// @ts-expect-error: `screen` returns what it declares
void ({ screen: () => ({ frame: () => 'one' }) } satisfies FramedExtension);
// A member every screen may lack leaves `screen` optional.
void ({} satisfies EngineExtension<{}, {}, { frame?(): number }>);
// A member named as a core one only narrows its type: core builds it, so no `screen` adds it.
type NarrowedKeyboard = EngineExtension<{}, {}, { readonly keyboard: Screen['keyboard'] & { dismiss(): Promise<void> } }>;
void ({} satisfies NarrowedKeyboard);
declare const narrowed: EngineHandle<unknown, 'ios', NarrowedKeyboard>;
assertType<Equal<ReturnType<EngineScreenOf<typeof narrowed>['keyboard']['dismiss']>, Promise<void>>>();
declare const framed: EngineHandle<unknown, 'web', FramedExtension>;
assertType<Equal<ReturnType<EngineScreenOf<typeof framed>['frame']>, number>>();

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
  // @ts-expect-error: operations are members of the handle `worker.open()` returns, not of the engine
  back: async () => undefined,
});
