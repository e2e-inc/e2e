import { EngineError, type LocatorActionKind, type PointerActionKind } from '@e2e-dev/core/engine';
import { screenOf, type RawNode } from './nodes.ts';
import type { AgentDeviceClient } from './options.ts';
import type { DeviceSelection } from './bindings.ts';
import type { ReadyDevice, Refusable } from './platforms.ts';
import { isSessionAlreadyActive } from './errors.ts';
import { cancelled } from './support.ts';
import type { RawCapture } from './surface.ts';

export const VEGA_ACTIONS: readonly LocatorActionKind[] = ['tap', 'doubleTap', 'multiTap', 'fill', 'clear', 'press', 'focus'];

export const VEGA_POINTER_ACTIONS: readonly PointerActionKind[] = ['tap'];

const KEYBOARD_KEYS: ReadonlySet<string | undefined> = new Set(['key_Done', 'key_Next', 'key_Clear']);

const PASSWORD_BULLET = '•';

export const VEGA_REFUSALS: Readonly<Record<Refusable, string>> = {
  appPath: 'agent-device cannot install a build on Vega OS; install it with `vega device install-app` and name its component id in app.bundleId',
  launchArguments: 'agent-device cannot pass launch arguments on Vega OS',
  permissions: 'agent-device cannot set permissions on Vega OS',
  links: 'agent-device cannot open links on Vega OS; open the app with app.open() and navigate inside it',
  enter: "agent-device cannot press Enter on Vega OS; press the remote with context.pressRemote('select')",
  delete: 'agent-device cannot press Backspace on Vega OS; clear the field with locator.clear() or fill()',
};

export async function findVegaDevice(client: AgentDeviceClient, selection: DeviceSelection): Promise<ReadyDevice> {
  const { serial, device } = selection;
  const name = device?.toLowerCase();
  const listed = await client.devices.list({ platform: 'vega' });
  const found = serial === undefined
    ? listed.find((entry) => name === undefined || entry.id.toLowerCase() === name || entry.name.toLowerCase() === name)
    : listed.find((entry) => entry.id === serial);
  const wanted = serial ?? device;
  if (found === undefined) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `${wanted === undefined ? 'no Vega device' : `no Vega device "${wanted}"`} is connected, and agent-device cannot start one: run \`vega virtual-device start\`, or connect a Vega OS TV in developer mode, and check that \`vega device list\` shows it`,
      { retryable: false },
    );
  }
  return { id: found.id, device: found.name, kind: found.kind };
}

export async function openVegaDevice(client: AgentDeviceClient, selection: DeviceSelection, signal: AbortSignal): Promise<ReadyDevice> {
  const found = await findVegaDevice(client, selection);
  if (signal.aborted) throw cancelled('boot was cancelled before the Vega session opened');
  try {
    await client.apps.open({ platform: 'vega', serial: found.id, snapshot: false });
  } catch (cause) {
    if (!isSessionAlreadyActive(cause)) throw cause;
  }
  return { ...found, deviceOnlySession: true };
}

export function readVegaCapture<Capture extends RawCapture>(raw: Capture, interactiveOnly: boolean): Capture {
  const captured = raw.nodes ?? [];
  const keys = captured.filter(({ identifier }) => KEYBOARD_KEYS.has(identifier));
  const nodes = redactKeyboardPreview(captured, keys, interactiveOnly);
  const viewport = raw.viewport ?? (interactiveOnly ? undefined : screenOf(nodes, ({ parentIndex }) => parentIndex === undefined));
  const keyboardKnown = keys.length > 0 || raw.truncated !== true;
  return {
    ...raw,
    nodes,
    ...(raw.keyboard === undefined && keyboardKnown ? { keyboard: { kind: 'visibility-only', visible: keys.length > 0 } } : {}),
    ...(viewport === undefined ? {} : { viewport }),
  };
}

function redactKeyboardPreview<Node extends RawNode>(nodes: readonly Node[], keys: readonly Node[], interactiveOnly: boolean): Node[] {
  const byIndex = new Map(nodes.map((node) => [node.index, node]));
  const windowOf = (node: Node): Node => {
    const visited = new Set<Node>();
    let top = node;
    while (top.parentIndex !== undefined && !visited.has(top)) {
      visited.add(top);
      const parent = byIndex.get(top.parentIndex);
      if (parent === undefined) break;
      top = parent;
    }
    return top;
  };
  const keyboards = new Set(keys.map(windowOf));
  const previews = (node: Node): boolean => {
    if (node.editable !== true || node.value === undefined) return false;
    if (!interactiveOnly && keyboards.has(windowOf(node))) return true;
    const unnamed = !node.identifier && !node.label;
    return unnamed && ((interactiveOnly && keys.length > 0) || node.value.startsWith(PASSWORD_BULLET));
  };
  return nodes.map((node) => {
    if (!previews(node)) return node;
    const { value: _, ...redacted } = node;
    return redacted as Node;
  });
}
