import type { EngineCall } from '@e2e-dev/core/engine';
import { isUnreadableScreen } from './errors.ts';
import { deletesFromNode, describeField, sendSoftKey, softKey, typesIntoNode } from './keyboard.ts';
import { mayTakeText } from './nodes.ts';
import { focusAfterTap, refind, type Aim, type NodeBinding } from './screen.ts';
import { notActionable, sleep, unsupported, type InputBudget } from './support.ts';
import type { SurfaceHost } from './surface-rest.ts';
import type { SurfaceScroll } from './surface-scroll.ts';

export interface Reached {
  readonly aim: Pick<Aim, 'point' | 'target'>;
  readonly found: NodeBinding;
}

interface KeyTarget {
  readonly host: SurfaceHost;
  readonly scroll: SurfaceScroll;
  readonly entry: NodeBinding;
  readonly operation: EngineCall;
  readonly input: InputBudget;
  readonly reach: () => Promise<Reached>;
}

const FOCUS_WAIT_MS = 2_000;

export async function pressKey(target: KeyTarget, key: string): Promise<unknown> {
  const { host: { link, rest }, entry, operation, input, reach } = target;
  const driver = link.requireDriver();
  const sent = softKey(key);
  const field = typesIntoNode(entry);
  const { node } = entry;
  if (sent.kind === 'delete' && (!deletesFromNode(node) || node.states?.disabled === true || node.states?.readonly === true)) {
    const instead = field && node.role === 'other' ? '; an unclassified element may hold text without being a field, so use fill() or clear() on it' : '';
    throw unsupported(`Backspace needs an enabled, editable field; node ${entry.id} is ${describeField(node)}${instead}`);
  }
  if (!field && target.host.options.platform === 'ios') {
    throw unsupported(`press needs a text field on iOS; node ${entry.id} is ${describeField(node)}. Use screen.keyboard.press() to send a key to the focused field`);
  }
  if (field && !(await keepsFocus(target))) {
    if (node.states?.disabled === true) {
      throw notActionable(`node ${entry.id} is ${describeField(node)}, which a tap does not focus, so the key would not reach it; nothing was sent. Wait until it is enabled (expect(locator).toBeEnabled()) before pressing`);
    }
    const { aim, found } = await reach();
    await input.send((call) => driver.tap(aim, call));
    if (operation.origin === 'agent') await rest.settleScreen(input, operation.signal);
    await tookFocus({ ...target, entry: found }, sent.kind === 'delete');
  }
  return input.send((call) => sendSoftKey(driver, sent, call));
}

export async function focusField(target: KeyTarget): Promise<void> {
  const { host: { link, options: { platform } }, operation, input, reach } = target;
  if (platform === 'android' && await keepsFocus(target)) return;
  const { aim, found } = await reach();
  await input.send((call) => link.requireDriver().tap(aim, call));
  if (platform !== 'android' || operation.origin !== 'test') return;
  await tookFocus({ ...target, entry: found }, false, true);
  await input.send((call) => link.requireDriver().caretToEnd(call));
}

async function keepsFocus({ scroll, entry, operation, input }: KeyTarget): Promise<boolean> {
  if (entry.node.states?.focused !== true) return false;
  return focusAfterTap(entry, (await scroll.fullScreen(operation, input)).index) === 'here';
}

async function tookFocus({ host, entry, operation, input }: KeyTarget, requirePositive: boolean, allowReplaced = false): Promise<void> {
  const { pollMs } = host.rest;
  const shownBefore = new Set(host.rest.latest?.index.map(({ raw }) => raw.viewId));
  const until = Date.now() + Math.min(FOCUS_WAIT_MS, input.remainingMs() / 2);
  for (;;) {
    let unreadable: unknown;
    let state: 'here' | 'elsewhere' | 'unreported' = 'unreported';
    try {
      const { index } = await host.readScreen(operation, input);
      state = focusAfterTap(entry, index);
      if (state === 'here') return;
      if (!requirePositive && !allowReplaced && state === 'unreported') return;
      if (allowReplaced && refind(entry, index) === undefined) return;
      if (allowReplaced && index.some(({ node, raw }) => node.states?.focused === true && mayTakeText(node) && !shownBefore.has(raw.viewId))) return;
    } catch (cause) {
      if (!isUnreadableScreen(cause)) throw cause;
      unreadable = cause;
    }
    if (Date.now() + pollMs >= until) {
      if (unreadable instanceof Error) throw unreadable;
      if (!requirePositive && state === 'unreported') return;
      const why = state === 'elsewhere' ? ', and another field has it' : '';
      const suffix = allowReplaced ? '' : ', so the key was not sent';
      throw notActionable(`node ${entry.id} did not take the focus after a tap${why}${suffix}`);
    }
    await sleep(pollMs, operation.signal);
  }
}
