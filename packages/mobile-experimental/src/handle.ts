import { customLocator, type EngineCall, type EngineSessionHandle, type EngineStorageData, type RevocableHandle } from '@e2e-dev/core/engine';
import { DEVICE_ACTIONS, DEVICE_POINTER_ACTIONS } from './actions.ts';
import { contextMembers, deviceMetadata } from './device.ts';
import type { MobileExtension } from './engine.ts';
import { appLabel, navigationLink, screenLink } from './links.ts';
import type { MobileNavigateOptions } from './fixtures.ts';
import { navigateOptions, openOptions } from './launch-options.ts';
import { ROOT_ID } from './nodes.ts';
import type { NativeMobileSurface, InstallAppOptions } from './surface.ts';
import type { InputBudget } from './support.ts';

/** One open handle on a mobile target: an app on one device, as `runtime.launch()` returns it. */
export type MobileHandle = EngineSessionHandle<MobileExtension>;

const surfaces = new WeakMap<MobileHandle, RevocableHandle<NativeMobileSurface>>();

export function surfaceOf(handle: MobileHandle): NativeMobileSurface | undefined {
  return surfaces.get(handle)?.current;
}

async function operate<T>(
  held: RevocableHandle<NativeMobileSurface>,
  label: string,
  call: EngineCall,
  run: (surface: NativeMobileSurface, budget: InputBudget) => Promise<T>,
  mutates = false,
): Promise<T> {
  const surface = held.value;
  const budget = surface.inputBudget(label, call);
  try {
    return await run(surface, budget);
  } catch (cause) {
    throw budget.settle(cause, mutates);
  }
}

function inApp<T>(
  held: RevocableHandle<NativeMobileSurface>,
  label: string,
  call: EngineCall,
  run: (surface: NativeMobileSurface, budget: InputBudget) => Promise<T>,
): Promise<T> {
  return operate(held, label, call, (surface, budget) => {
    surface.apps.requireApp();
    return run(surface, budget);
  });
}

export function sessionHandle(held: RevocableHandle<NativeMobileSurface>): MobileHandle {
  const handle: MobileHandle = {
    observe: (options, call) => operate(held, 'observe', call, (surface, budget) => surface.observe(call, options, budget)),
    locate: (expression, call) => operate(held, 'locate', call, (surface, budget) => surface.locate(expression, call, budget)),
    measureViewportIntersection: (ref, call) => operate(held, 'viewport intersection', call, (surface) => surface.viewportIntersection(ref)),
    perform: (ref, action, call) =>
      inApp(held, action.kind, call, ({ actions }, budget) => (ref.id === ROOT_ID ? actions.onScreen(action, call, budget) : actions.onNode(ref, action, call, budget))),
    actions: { kinds: DEVICE_ACTIONS, position: true },
    performAt: (point, action, call) => inApp(held, action.kind, call, (surface, budget) => surface.actions.atPoint(point, action, call, budget)),
    pointerActions: { kinds: DEVICE_POINTER_ACTIONS },
    info: async () => held.value.info(),
    navigate: async ({ url, options }, call) => {
      const checked = navigateOptions(options as MobileNavigateOptions | undefined);
      const agent = call.origin === 'agent';
      await operate(held, agent ? 'open link' : 'screen.navigate', call, ({ apps }, budget) =>
        apps.navigate((agent ? navigationLink : screenLink)(url, apps.declared.linkBase), checked.app, call, budget));
    },
    back: (call) => inApp(held, 'back', call, (surface, budget) => surface.actions.back(call, budget)),
    openApp: (options, call) => operate(held, 'app.open', call, (surface) => surface.apps.openRequestedApp(openOptions(options), call), true),
    reset: (call) => operate(held, 'reset', call, (surface) => surface.apps.reset(call), true),
    closeApp: (call) => operate(held, 'close', call, (surface) => surface.apps.closeApp(call), true),
    keyboard: {
      type: ({ text, replace }, call) => inApp(held, 'type', call, (surface, budget) => surface.actions.typeText(text, { replace: replace === true }, call, budget)),
      press: ({ key, modifiers }, call) =>
        inApp(held, 'press', call, (surface, budget) => surface.actions.pressFocusedKey(modifiers === undefined || modifiers.length === 0 ? key : `${modifiers.join('+')}+${key}`, call, budget)),
      dismiss: (call) => inApp(held, 'keyboard dismiss', call, (surface, budget) => surface.actions.dismissKeyboard(call, budget)),
    },
    artifacts: {
      screenshot: (options, call) => operate(held, 'screenshot', call, (surface, budget) => surface.screenshot(options, call, budget)),
      startVideo: (call) => operate(held, 'start video', call, (surface) => surface.startVideo(call)),
      stopVideo: (call) => operate(held, 'stop video', call, (surface) => surface.stopVideo(call)),
    },
    ...(held.value.supportsStorage
      ? {
          storage: {
            get: (call: EngineCall) => operate(held, 'storage read', call, (surface) => surface.stateLifecycle.capture(call)),
            set: (storage: EngineStorageData, call: EngineCall) =>
              operate(held, 'storage write', call, (surface) => surface.stateLifecycle.restore(storage, call), true),
          },
        }
      : {}),
    extend: (step) => {
      const appId = (app?: string): string => appLabel(app ?? held.current?.apps.pinnedApp ?? 'app');
      return {
        context: contextMembers(held, step),
        metadata: deviceMetadata(held),
        app: {
          install: step(
            {
              name: 'app.install',
              label: (appPath?: string) => {
                if (typeof appPath === 'string') return appPath;
                return appPath === undefined ? (held.current?.apps.declared.appPath ?? 'appPath') : typeof appPath;
              },
            },
            (call, appPath?: string, options?: InstallAppOptions) => held.value.apps.installApp(appPath, options ?? {}, call),
          ),
          uninstall: step({ name: 'app.uninstall', label: appId }, (call, app?: string) => held.value.apps.uninstallApp(app, call)),
          isInstalled: step({ name: 'app.isInstalled', label: appId }, (call, app?: string) => held.value.apps.isAppInstalled(app, call)),
        },
        screen: (own, screenStep) => ({
          viewport: screenStep({ name: 'screen.viewport' }, (call) => held.value.viewport(call, held.value.inputBudget('screen.viewport', call))),
          locator: (selector: string) => customLocator(own, { kind: 'custom', type: 'selector', value: selector }),
        }),
        keyboard: (core, screenStep) => {
          if (core.dismiss === undefined) throw new Error('Mobile handles require keyboard.dismiss');
          return {
            ...core,
            // oxlint-disable-next-line typescript/unbound-method -- core's own dismiss, passed through unchanged like the spread passes type and press
            dismiss: core.dismiss,
            isShown: screenStep({ name: 'screen.keyboard.isShown' }, (call) => held.value.keyboardShown(call, held.value.inputBudget('screen.keyboard.isShown', call))),
          };
        },
      };
    },
    dispose: (options) => held.dispose(options),
  };
  surfaces.set(handle, held);
  return handle;
}
