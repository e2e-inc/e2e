import type { ViewportPoint } from '@e2e-dev/core/engine';
import type { ElectronMainModule } from './fixtures.ts';

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Placement {
  readonly shown: boolean;
  readonly rect: Rect;
  readonly offset: { readonly x: number; readonly y: number };
  readonly zoom: number;
  readonly above: readonly Rect[];
}

export type PageRole = 'window' | 'view' | 'other';

export const HIDDEN_VIEW = 'it is not visible: the app hid the view that shows it, or took the view out of its window';

const COVERED_BY_VIEW = 'another view of the window would receive the click';

const OUTSIDE_VIEW = 'it is outside the part of its view that the window shows';

export function blockedAt(placement: Placement | undefined, point: ViewportPoint): string | undefined {
  if (placement === undefined) return undefined;
  if (!placement.shown) return HIDDEN_VIEW;
  const x = placement.offset.x + point.x * placement.zoom;
  const y = placement.offset.y + point.y * placement.zoom;
  const inside = (rect: Rect): boolean => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
  if (!inside(placement.rect)) return OUTSIDE_VIEW;
  return placement.above.some(inside) ? COVERED_BY_VIEW : undefined;
}

export function rolesOf({ BrowserWindow, webContents }: ElectronMainModule, targetIds: readonly string[]): Record<string, PageRole> {
  const roles: Record<string, PageRole> = {};
  for (const id of targetIds) {
    const contents = webContents.fromDevToolsTargetId(id);
    if (contents === undefined) continue;
    if (contents.getType() === 'webview') roles[id] = 'other';
    else roles[id] = BrowserWindow.fromWebContents(contents)?.webContents === contents ? 'window' : 'view';
  }
  return roles;
}

export function placementOf({ BaseWindow, BrowserWindow, WebContentsView, webContents }: ElectronMainModule, targetId: string): Placement | null {
  const contents = webContents.fromDevToolsTargetId(targetId);
  if (contents === undefined || contents.getType() === 'webview') return null;
  const clip = (rect: Rect, bounds: Rect): Rect => {
    const x = Math.max(rect.x, bounds.x);
    const y = Math.max(rect.y, bounds.y);
    return { x, y, width: Math.max(0, Math.min(rect.x + rect.width, bounds.x + bounds.width) - x), height: Math.max(0, Math.min(rect.y + rect.height, bounds.y + bounds.height) - y) };
  };
  const drawn = (rect: Rect): boolean => rect.width > 0 && rect.height > 0;
  const visibleView = (view: Electron.View): boolean => !('getVisible' in view) || typeof view.getVisible !== 'function' || view.getVisible();
  for (const window of BaseWindow.getAllWindows()) {
    const { width, height } = window.getContentBounds();
    const whole = { x: 0, y: 0, width, height };
    const layers: { readonly contents: Electron.WebContents; readonly rect: Rect; readonly origin: { x: number; y: number }; readonly shown: boolean }[] = [];
    if (window instanceof BrowserWindow) layers.push({ contents: window.webContents, rect: whole, origin: { x: 0, y: 0 }, shown: true });
    const walk = (view: Electron.View, origin: { x: number; y: number }, bounds: Rect, shown: boolean): void => {
      for (const child of view.children) {
        const own = child.getBounds();
        const at = { x: origin.x + own.x, y: origin.y + own.y };
        const rect = clip({ ...at, width: own.width, height: own.height }, bounds);
        const visible = shown && visibleView(child);
        if (child instanceof WebContentsView) layers.push({ contents: child.webContents, rect, origin: at, shown: visible });
        walk(child, at, rect, visible);
      }
    };
    const root = window.contentView;
    const rootShown = visibleView(root);
    if (root instanceof WebContentsView) layers.push({ contents: root.webContents, rect: whole, origin: { x: 0, y: 0 }, shown: rootShown });
    walk(root, { x: 0, y: 0 }, whole, rootShown);
    const index = layers.findIndex((layer) => layer.contents === contents);
    const layer = layers[index];
    if (layer === undefined) continue;
    const above = layers.slice(index + 1).filter((each) => each.shown && drawn(each.rect)).map((each) => each.rect);
    return { shown: layer.shown && drawn(layer.rect), rect: layer.rect, offset: layer.origin, zoom: contents.getZoomFactor(), above };
  }
  return { shown: false, rect: { x: 0, y: 0, width: 0, height: 0 }, offset: { x: 0, y: 0 }, zoom: 1, above: [] };
}
