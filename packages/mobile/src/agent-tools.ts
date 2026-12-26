import type { Tool } from 'ai';
import { z } from 'zod';
import { defineTool, type DefinedTool } from '@e2e-dev/core/agent';
import { EngineError, TestError } from '@e2e-dev/core/engine';
import { isAppNotInstalled } from './errors.ts';
import type { MobileToolPack } from './options.ts';
import { pressRemote, REMOTE_KEYS } from './remote.ts';
import type { AgentDeviceSurface, FoldPose } from './surface.ts';

function deviceTool<INPUT>(definition: Tool<INPUT, string>): Tool<INPUT, string> {
  return definition;
}

function appUnderTest(surface: AgentDeviceSurface): string {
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

const abort = (options: { abortSignal?: AbortSignal }): AbortSignal | undefined => options.abortSignal;

type ActiveSurface = () => AgentDeviceSurface;

type ToolPack = Readonly<Record<string, DefinedTool>>;

function deviceTools(active: ActiveSurface): ToolPack {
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
            await surface.openApp(target, { relaunch: relaunch === true }, abort(options) ?? new AbortController().signal);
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
          const surface = active();
          await surface.deviceCommand('alert', (client) => client.command.alert({ ...surface.selection(), action }), abort(options));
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
          const surface = active();
          const signal = abort(options) ?? new AbortController().signal;
          for (let pressed = 0; pressed < times; pressed += 1) {
            await surface.deviceScreenCommand('tv_remote', (client) => pressRemote(client, key, surface.selection()), signal);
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
          'Fold or unfold a foldable device. closed puts the app on the outer (cover) display, open lays the inner display flat, and half-open bends it like a book. The app moves to the other display and can change its layout, so read the screen again before the next action. On the iPhone Duo simulator a fold takes 10 to 16 seconds.',
        inputSchema: z.object({ pose: z.enum(FOLD_POSES) }),
        execute: async ({ pose }, options) => {
          await active().fold(pose, abort(options) ?? new AbortController().signal);
          return FOLDED[pose];
        },
      }),
      { mutates: true },
    ),
  };
}

const PACKS: Readonly<Record<MobileToolPack, (active: ActiveSurface) => ToolPack>> = {
  device: deviceTools,
  tv: tvTools,
  fold: foldTools,
};

export function agentTools(packs: readonly MobileToolPack[], active: ActiveSurface): ToolPack {
  return Object.assign({}, ...packs.map((name) => PACKS[name](active))) as ToolPack;
}
