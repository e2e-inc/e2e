import { KEY_NAMES, parseKey, type SemanticNode, type ViewportPoint } from '@e2e-dev/core/engine';
import type { DriverCall, OpenMobileDriver } from './driver.ts';
import { keyboardOnScreen } from './nodes.ts';
import type { Screen } from './screen.ts';
import { contains, notActionable, underKeyboard, unsupported } from './support.ts';
import type { Envelope, RawSnapshot } from './wire.ts';

export function refuseKeyboard(what: string, point: ViewportPoint, { capture: { raw }, keyboard, viewport }: Screen): void {
  const placed = keyboard !== undefined && keyboard.width > 0 && keyboard.height > 0;
  if (placed && contains(keyboard, point)) throw notActionable(underKeyboard(what));
  if (raw.keyboard.state === 'unknown') {
    throw notActionable(`${what} may be under the soft keyboard: the screen was read with nodes left out (the tree was cut), so the keyboard cannot be placed. Act on a listed node instead. Nothing was sent.`);
  }
  if (!placed) {
    if (raw.keyboard.state === 'visible') throw notActionable(`${what} may be under the soft keyboard: its position is unknown. Nothing was sent.`);
    return;
  }
  const bottom = keyboard.y + keyboard.height;
  const gap = viewport.height - bottom;
  const width = Math.min(viewport.width, keyboard.x + keyboard.width) - Math.max(0, keyboard.x);
  const onCompactDock = Math.min(viewport.width, viewport.height) < 600
    && width >= viewport.width * 0.95 && gap > 0 && gap <= 60 && point.y >= bottom;
  const onAccessory = raw.nodes.some(({ onKeyboard, invisible, role, rect }) =>
    onKeyboard && !invisible && role !== 'Other' && role !== 'Window'
    && rect.width > 0 && rect.height > 0 && rect.height < viewport.height * 0.4 && contains(rect, point));
  if (onCompactDock || onAccessory) throw notActionable(underKeyboard(what));
}

export function keyboardShownIn({ keyboard, nodes, viewport }: Pick<RawSnapshot, 'keyboard' | 'nodes' | 'viewport'>): boolean | undefined {
  if (keyboard.state !== 'unknown') return keyboard.state === 'visible';
  return keyboardOnScreen(nodes, viewport) ? true : undefined;
}

export type SoftKey = { readonly kind: 'enter' } | { readonly kind: 'delete' } | { readonly kind: 'text'; readonly text: string };

export function softKey(key: string): SoftKey {
  const parsed = parseKey(key);
  if (parsed === undefined) {
    throw unsupported(`"${key}" is not a key: press takes one key in the form [Modifier+]...Key, a named key (${KEY_NAMES.join(', ')}) or one character`);
  }
  if (parsed.modifiers.length > 0) {
    throw unsupported(`a device surface cannot hold ${parsed.modifiers.join('+')}; press the key alone`);
  }
  if (parsed.key.kind === 'char') return { kind: 'text', text: parsed.key.char };
  switch (parsed.key.name) {
    case 'Enter':
      return { kind: 'enter' };
    case 'Space':
      return { kind: 'text', text: ' ' };
    case 'Backspace':
      return { kind: 'delete' };
    default:
      throw unsupported(
        `a device surface cannot press ${parsed.key.name}; only Enter, Space, Backspace, and single characters reach the soft keyboard`,
      );
  }
}

export function typesIntoNode(field: { readonly node: SemanticNode; readonly takesText: boolean }): boolean {
  return field.takesText && (field.node.role !== 'combobox' || field.node.states?.readonly === false);
}

export function deletesFromNode(node: SemanticNode): boolean {
  return node.role === 'textbox' || node.role === 'searchbox' || (node.role === 'combobox' && node.states?.readonly === false);
}

export function describeField(node: SemanticNode): string {
  const role = node.role ?? 'unknown';
  if (node.states?.disabled === true) return `a disabled ${role}`;
  if (node.states?.readonly === true) return `a read-only ${role}`;
  return role;
}

export function sendSoftKey(driver: OpenMobileDriver, key: SoftKey, call: DriverCall): Promise<Envelope<null>> {
  if (key.kind === 'text') return driver.typeText({ text: key.text, sensitive: false }, call);
  return driver.pressKey({ key: key.kind === 'enter' ? 'Enter' : 'Backspace' }, call);
}
