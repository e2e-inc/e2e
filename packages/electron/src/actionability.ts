import { pollCondition, withTimeout, type Deadline, type EngineCall, type ViewportPoint } from '@e2e-dev/core/engine';
import { RETRY_ALIGNS, type Readiness, type ScrollAlign } from '@e2e-dev/dom';
import type { DevTools } from './devtools.ts';
import { nodeGone, notActionable } from './errors.ts';
import { nextFrame, type NodeOps } from './in-page/node-ops.ts';
import { blockedAt, HIDDEN_VIEW } from './views.ts';
import type { AppWindow } from './windows.ts';

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WaitTarget {
  readonly devtools: DevTools;
  readonly window: AppWindow;
  readonly backendNodeId: number;
  readonly operation: EngineCall;
  readonly deadline: Deadline;
}

type ReadinessCheck = { [K in keyof NodeOps]: ReturnType<NodeOps[K]> extends Readiness ? K : never }[keyof NodeOps];

const INERT_REASONS = new Set(['activeModalDialog', 'inertElement']);

const COVERED_ALIGNS: readonly (ScrollAlign | undefined)[] = [undefined, ...RETRY_ALIGNS];

async function blocked(target: WaitTarget): Promise<boolean> {
  const { nodes } = await target.window.page.session.send('Accessibility.getPartialAXTree', { backendNodeId: target.backendNodeId, fetchRelatives: false });
  return nodes[0]?.ignoredReasons?.some((reason) => INERT_REASONS.has(reason.name)) === true;
}

export async function checkStable(target: WaitTarget, last: string | undefined): Promise<Readiness> {
  const cut = new Error('the stability read outlasted the wait');
  try {
    const still = await withTimeout(holdsStill(target), Math.max(1, target.deadline.remaining()), () => cut);
    return still ? { ok: true } : { ok: false, reason: 'it is not stable (it is still moving)' };
  } catch (cause) {
    if (cause !== cut) throw cause;
    return { ok: false, reason: last ?? 'it is not stable (its window drew no two frames in time to show it holding still)' };
  }
}

async function holdsStill(target: WaitTarget): Promise<boolean> {
  const { devtools, window, backendNodeId } = target;
  const first = await devtools.callOn(window.page, backendNodeId, 'stableBox');
  if (first.moving) return false;
  await window.page.evaluate(nextFrame);
  const second = await devtools.callOn(window.page, backendNodeId, 'stableBox');
  const [a, b] = [first.box, second.box];
  return !second.moving && (a === null || b === null ? a === b : a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

export async function waitReady<K extends ReadinessCheck>(target: WaitTarget, check: K, ...args: Parameters<NodeOps[K]>): Promise<void> {
  let reason = '';
  await pollCondition({
    deadline: target.deadline,
    signal: target.operation.signal,
    negated: false,
    evaluate: async () => {
      const state: Readiness = await target.devtools.callOn(target.window.page, target.backendNodeId, check, ...args);
      if (!state.ok && state.final === true) throw notActionable(`the element cannot take the action: ${state.reason}`);
      const hidden = state.ok && check !== 'checkFileInput' && (await target.window.page.placement())?.shown === false;
      if (hidden) {
        reason = HIDDEN_VIEW;
        return false;
      }
      if (state.ok && (check === 'checkConnected' || !(await blocked(target)))) return true;
      reason = state.ok ? 'it is inert (a modal or the app blocks it)' : state.reason;
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

export async function hitTest(target: Pick<WaitTarget, 'devtools' | 'window' | 'backendNodeId'>, x: number, y: number): Promise<Readiness> {
  const { devtools, window, backendNodeId } = target;
  const hit = await devtools.callOn(window.page, backendNodeId, 'hitTest', x, y);
  return hit.ok || (await devtools.callOn(window.page, backendNodeId, 'ownTreeHit', x, y)) ? { ok: true } : hit;
}

async function webviewRefuses({ devtools, window }: WaitTarget, point: ViewportPoint, scroll: boolean, align: ScrollAlign | undefined): Promise<{ readonly reason: string; readonly covered: boolean } | undefined> {
  if (!window.page.isGuest()) return undefined;
  const webview = await window.page.webview();
  if (webview === undefined) return undefined;
  const shown = await devtools.callOn(webview.page, webview.backendNodeId, 'checkFrameOwner', true);
  if (!shown.ok) return { reason: shown.reason, covered: false };
  const viewport = await window.page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const at = await devtools.callOn(webview.page, webview.backendNodeId, 'guestPoint', point.x, point.y, viewport.width, viewport.height, scroll, ...(align === undefined ? ([] as const) : ([align] as const)));
  if (at === null) return { reason: 'the <webview> that shows it is not visible', covered: false };
  if (await devtools.callOn(webview.page, webview.backendNodeId, 'ownTreeHit', at.x, at.y)) return undefined;
  const hit = await devtools.callOn(webview.page, webview.backendNodeId, 'hitTest', at.x, at.y);
  return { reason: `the <webview> that shows it would not receive the click${hit.ok ? '' : `: ${hit.reason}`}`, covered: true };
}

export async function actionablePoint(
  target: WaitTarget,
  enabled: boolean,
  { scroll = true, stable = false, control }: { readonly scroll?: boolean; readonly stable?: boolean; readonly control?: number } = {},
): Promise<ViewportPoint> {
  const { devtools, window, backendNodeId } = target;
  let reason: string | undefined;
  let point: ViewportPoint | undefined;
  let covered = false;
  let retries = 0;
  const shown = async (at: ViewportPoint, align: ScrollAlign | undefined): Promise<ViewportPoint | string> => {
    const refusal = blockedAt(await window.page.placement(), at);
    if (refusal !== undefined) {
      covered = refusal !== HIDDEN_VIEW;
      return refusal;
    }
    const refused = await webviewRefuses(target, at, scroll, align);
    covered = refused?.covered === true;
    return refused?.reason ?? at;
  };
  const probe = async (): Promise<ViewportPoint | string> => {
    if (covered && scroll) retries += 1;
    const align = covered && scroll ? COVERED_ALIGNS[retries % COVERED_ALIGNS.length] : undefined;
    covered = false;
    const alignment = align === undefined ? ([] as const) : ([align] as const);
    let probed = await devtools.callOn(window.page, backendNodeId, 'probeActionable', enabled, scroll, ...alignment);
    if (stable && (probed.ok || probed.covered === true)) {
      const still = await checkStable(target, reason);
      if (!still.ok) return still.reason;
      if (control !== undefined) {
        const controlRested = await devtools.callOn(window.page, control, 'checkControlEnabled');
        if (!controlRested.ok) return controlRested.reason;
      }
      probed = await devtools.callOn(window.page, backendNodeId, 'probeActionable', enabled, false);
    }
    if (probed.ok) return await shown(hundredths(probed.point), align);
    if (probed.covered === true) {
      const { box } = await devtools.callOn(window.page, backendNodeId, 'stableBox', false);
      const own = box === null ? null : await devtools.callOn(window.page, backendNodeId, 'ownTreePoint', box);
      if (own !== null) return await shown(hundredths(own), align);
    }
    covered = probed.covered === true || probed.outside === true;
    return probed.reason;
  };
  await pollCondition({
    deadline: target.deadline,
    signal: target.operation.signal,
    negated: false,
    evaluate: async () => {
      const found = await probe();
      if (typeof found === 'string') {
        reason = found;
        return false;
      }
      point = found;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason ?? 'it never became actionable'}`),
  });
  if (point === undefined) throw notActionable(`the element cannot take the action: ${reason ?? 'it never became actionable'}`);
  return point;
}

export async function contentBox(target: Pick<WaitTarget, 'devtools' | 'window' | 'backendNodeId'>): Promise<Box | undefined> {
  const { session } = target.window.page;
  const { quads } = await session.send('DOM.getContentQuads', { backendNodeId: target.backendNodeId }).catch((cause: unknown) => {
    if (cause instanceof Error && nodeGone(cause)) throw cause;
    return { quads: [] as number[][] };
  });
  return quads.map(boxOf).find((box) => box.width * box.height > 0);
}

export function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

function hundredths(point: ViewportPoint): ViewportPoint {
  return { x: Math.trunc(point.x * 100) / 100, y: Math.trunc(point.y * 100) / 100 };
}

function boxOf(quad: readonly number[]): Box {
  const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
  const ys = [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}
