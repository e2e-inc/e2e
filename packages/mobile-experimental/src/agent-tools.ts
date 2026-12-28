import type { Tool } from 'ai';
import { z } from 'zod';
import { defineTool, type DefinedTool } from '@e2e-dev/core/agent';
import { EngineError, TestError } from '@e2e-dev/core/engine';
import { isAppNotInstalled } from './errors.ts';
import { REMOTE_KEYS } from './remote.ts';
import type { Operation } from './support.ts';
import type { NativeMobileSurface } from './surface.ts';
import type { FoldPose } from './wire.ts';

function deviceTool<INPUT>(definition: Tool<INPUT, string>): Tool<INPUT, string> {
  return definition;
}

function appUnderTest(surface: NativeMobileSurface): string {
  const app = surface.pinnedApp;
  if (app === undefined) {
    throw new EngineError(
      'INVALID_STATE',
      "this target pins no app under test (no app.bundleId or app.appPath), so open_app needs the app's bundle id, package, or display name",
      { retryable: false },
    );
  }
  return app;
}

const TOOL_TIMEOUT_MS = 60_000;

function toolCall({ abortSignal }: { abortSignal?: AbortSignal }): Operation {
  return { timeoutMs: TOOL_TIMEOUT_MS, signal: abortSignal ?? new AbortController().signal };
}

type ActiveSurface = () => NativeMobileSurface;

type ToolPack = Readonly<Record<string, DefinedTool>>;

function appTools(active: ActiveSurface): ToolPack {
  return {
    open_app: defineTool(
      deviceTool({
        description:
          'Bring an app to the foreground. Omit app to return to the app under test, e.g. after a system sheet or another app took over the screen; pass a bundle id, package, or display name (e.g. "Settings") only for another app. Set relaunch to restart it fresh. Takes an app, not a URL: a link is refused.',
        inputSchema: z.object({ app: z.string().min(1).optional(), relaunch: z.boolean().optional() }),
        execute: async ({ app, relaunch }, options) => {
          const surface = active();
          const target = app ?? appUnderTest(surface);
          try {
            await surface.openApp(target, { relaunch: relaunch === true }, toolCall(options));
          } catch (error) {
            if (app === undefined || !isAppNotInstalled(error)) throw error;
            throw new TestError(
              'INVALID_ARGUMENT',
              `open ${target} failed: no installed app matches that name. Omit app to return to the app under test, or pass an installed app's exact bundle id or package.`,
              { retryable: false, cause: error },
            );
          }
          return app === undefined ? `Opened the app under test (${target}).` : `Opened ${app}.`;
        },
      }),
      { mutates: true },
    ),
    alert: defineTool(
      deviceTool({
        description:
          'Accept or dismiss a visible system alert or permission prompt. Use it when the alert\'s buttons are not listed on screen; a listed button tapped by id is the same tap and replays from the trace cache, this tool does not.',
        inputSchema: z.object({ action: z.enum(['accept', 'dismiss']) }),
        execute: async ({ action }, options) => {
          await active().screenCommand('alert', (driver, call) => driver.alert(action, call), toolCall(options));
          return `Alert ${action}ed.`;
        },
      }),
      { mutates: true },
    ),
  };
}

function tvTools(active: ActiveSurface): ToolPack {
  return {
    tv_remote: defineTool(
      deviceTool({
        description:
          "Press a button on the TV's remote, up to 20 times in one call. A TV has no touch screen: the D-pad (up, down, left, right) moves the focus and select activates what is focused. back and menu leave a screen, home opens the launcher, and the media keys control playback (an Apple TV has none).",
        inputSchema: z.object({ key: z.enum(REMOTE_KEYS), times: z.number().int().min(1).max(20).optional() }),
        execute: async ({ key, times = 1 }, options) => {
          const operation = toolCall(options);
          for (let pressed = 0; pressed < times; pressed += 1) {
            await active().screenCommand('tv_remote', (driver, call) => driver.pressRemote(key, call), operation);
          }
          return times === 1 ? `Pressed ${key} on the remote.` : `Pressed ${key} on the remote ${String(times)} times.`;
        },
      }),
      { mutates: true },
    ),
  };
}

const FOLD_POSES = ['closed', 'half-open', 'open'] as const satisfies readonly FoldPose[];

const FOLDED: Readonly<Record<FoldPose, string>> = {
  closed: 'Folded the device closed; the app is on the outer display.',
  'half-open': 'Folded the device half-open; the app is on the inner display.',
  open: 'Unfolded the device flat; the app is on the inner display.',
};

function foldTools(active: ActiveSurface): ToolPack {
  return {
    fold: defineTool(
      deviceTool({
        description:
          'Fold or unfold a foldable device. closed puts the app on the outer (cover) display, open lays the inner display flat, and half-open bends it like a book. The app moves to the other display and can change its layout, so read the screen again before the next action.',
        inputSchema: z.object({ pose: z.enum(FOLD_POSES) }),
        execute: async ({ pose }, options) => {
          await active().screenCommand('fold', (driver, call) => driver.fold(pose, call), toolCall(options));
          return FOLDED[pose];
        },
      }),
      { mutates: true },
    ),
  };
}

export function agentTools(active: ActiveSurface): ToolPack {
  const { device, folds } = active().requireDriver().session;
  return {
    ...appTools(active),
    ...(device.kind === 'tv' ? tvTools(active) : {}),
    ...(folds ? foldTools(active) : {}),
  };
}
