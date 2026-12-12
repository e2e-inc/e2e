/** Locator action dispatch for the Playwright engine. */

import type { ElementHandle, Page } from 'playwright-core';
import { Deadline, EngineError, pollCondition, TestError, type KeyModifier, type LocatorAction, type NodeRef, type PointerAction, type ViewportPoint } from '@e2e-dev/core/engine';
import {
  asActionable,
  isClassified,
  isNavigationRace,
  isPwTimeout,
  isSelectorParseError,
  message,
  nearestPixel,
  performElementSwipe,
  performPointDrag,
  performPointerDrag,
  performViewportSwipe,
  POST_DISPATCH_PATTERN,
  statPath,
  translatePwError,
  targetPage,
  type ActionTarget,
} from './support.ts';
import type { ClockHost } from './clock.ts';
import type { ConnectionBudget } from './operation-budget.ts';
import { CLOSED_SHADOW_ROOTS_KEY } from './closed-shadow.ts';
import { scrollToEdge } from './scroll-to.ts';

/** How long a long press holds the button when the action names no duration. */
const DEFAULT_LONG_PRESS_MS = 500;

/** The keys a click holds, as Playwright's `modifiers` takes them; the contract spells them the same. */
function heldKeys(action: Extract<LocatorAction, { kind: 'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap' }>): { modifiers?: KeyModifier[] } {
  return action.modifiers === undefined ? {} : { modifiers: [...action.modifiers] };
}

/** Playwright's words for an element handle whose element left the DOM. */
const DETACHED_PATTERN = /element (is |was )?(detached|not attached)/i;

/**
 * Sets a checkbox, switch, or radio to `checked` with one click, as
 * Playwright's `check` does, apart from the reads after the click. Playwright
 * reads the state once; here it is polled until the operation's deadline, so
 * a control that commits its new state after an await or a timer passes, and
 * one that never changes fails at the deadline. A control that is gone by
 * the first read (an app that swaps a picked radio for its selected view, or
 * navigates on change) took the click, so the action is done, where
 * Playwright reports it detached as if the click never happened. One that
 * goes later, still in its old state, may have been replaced for any reason,
 * so it fails rather than passing on a click the app rejected. Whatever took
 * its place is not read: the next observation or assertion shows it, as it
 * does after a tap.
 * The reads and the click share one element, so the state before and after
 * the click is one control's.
 */
async function setChecked(target: ActionTarget, checked: boolean, operation: ConnectionBudget): Promise<void> {
  const deadline = new Deadline(operation.timeoutMs);
  // Playwright reads a timeout of 0 as no timeout at all.
  const remaining = (): number => Math.max(1, deadline.remaining());
  const element =
    target.kind === 'element' ? target.element : await target.locator.elementHandle({ timeout: operation.timeoutMs });
  const verb = checked ? 'check' : 'uncheck';
  try {
    if ((await element.isChecked()) === checked) return;
    const radio = checked ? undefined : await radioKind(element);
    if (radio === 'native') {
      throw new EngineError('NOT_ACTIONABLE', 'uncheck cannot clear a radio button; select another radio in its group', {
        retryable: false,
      });
    }
    await clickControl({ kind: 'element', element }, verb, { timeout: remaining(), signal: operation.signal });
    const hint = radio === 'aria' ? '; a radio usually clears only when another radio in its group is selected' : '';
    const unchanged = (detail = ''): EngineError =>
      new EngineError('NOT_ACTIONABLE', `${verb} clicked the control but its checked state did not change${detail}${hint}`, {
        retryable: false,
      });
    let firstRead = true;
    await pollCondition({
      deadline,
      signal: operation.signal,
      negated: false,
      evaluate: async () => {
        const first = firstRead;
        firstRead = false;
        try {
          return (await element.isChecked()) === checked;
        } catch (cause) {
          if (!DETACHED_PATTERN.test(message(cause)) && !isNavigationRace(cause)) throw cause;
          if (first) return true;
          throw unchanged(' before the control was replaced');
        }
      },
      onTimeout: () => unchanged(),
    });
  } finally {
    if (target.kind === 'locator') void element.dispose().catch(() => undefined);
  }
}

/**
 * What the page throws while a checkbox or radio and every one of its labels
 * are unrendered, so a click could reach none of them yet.
 */
const UNRENDERED = 'the control and its labels are not visible';

/**
 * Where to click a stand-in label, in its frame's own pixels: `offset` from
 * the top-left corner of the box its client rects span, and `border` its
 * border widths as Playwright reads them.
 */
interface Placement {
  offset: { x: number; y: number };
  border: { left: number; top: number };
}

/**
 * Where `pickStandIn` records a label's placement: under a registry symbol,
 * like the read selector's reads, so nothing a key listing shows. The pick
 * then returns the label element alone, and a pick of none needs no further
 * call to the page.
 */
const PLACEMENT_KEY = 'e2e.standIn.placement';

/**
 * Runs in the page: the placement `pickStandIn` left on a label, and the size
 * of the box its client rects span, as Playwright measures the label.
 */
function placedSpanOf(label: HTMLLabelElement, key: string): { placement: Placement | undefined; width: number; height: number } {
  const placement: Placement | undefined = Reflect.get(label, Symbol.for(key));
  const rects = [label.getBoundingClientRect(), ...label.getClientRects()];
  const width = Math.max(...rects.map((rect) => rect.right)) - Math.min(...rects.map((rect) => rect.left));
  const height = Math.max(...rects.map((rect) => rect.bottom)) - Math.min(...rects.map((rect) => rect.top));
  return { placement, width, height };
}

/**
 * The `position` Playwright clicks a stand-in label at. Playwright adds it and
 * the border to the label's box in the page, which a scaled ancestor frame
 * stretches, so the offset is scaled from the frame's pixels to that box. Both
 * boxes are read now, so a label that reflowed since it was picked is not
 * taken for a scaled one.
 */
async function positionOf(label: ElementHandle<HTMLLabelElement>): Promise<{ x: number; y: number }> {
  const [drawn, span] = await Promise.all([label.boundingBox(), label.evaluate(placedSpanOf, PLACEMENT_KEY)]);
  if (span.placement === undefined) throw new Error('the stand-in label lost its placement');
  const { offset, border } = span.placement;
  const scaleX = drawn === null || span.width <= 0 ? 1 : drawn.width / span.width;
  const scaleY = drawn === null || span.height <= 0 ? 1 : drawn.height / span.height;
  return { x: offset.x * scaleX - border.left, y: offset.y * scaleY - border.top };
}

/**
 * Runs in the page. Returns the label to click in place of a checkbox or
 * radio that a click cannot reach at its own centre, with the point to click
 * it at recorded on the label under `PLACEMENT_KEY`, or null to click the
 * control itself. Element Plus hides the native input under its label's
 * styled spans with `z-index: -1` or gives it no box, and `sr-only` clips it,
 * so Playwright refuses the input (`<span> intercepts pointer events`,
 * `element is not visible`) though a user's click reaches it through the
 * label. The point is the control's centre when it falls inside
 * the label, else the centre of the part of the label's first line a click
 * can reach, as the browser clips it, and it is the point hit-tested here: a
 * label with a link or other control there is never chosen, nor one where its
 * layout puts one, which something on top now would hide. A hidden document,
 * or one that renders no frame within 100 ms, clips to the viewport only. The
 * choice reads the control and its labels only, past anything else on top (a
 * loading mask, a modal), which Playwright's checks on the label then wait
 * out or fail on. Throws `UNRENDERED` while the point hits none of them yet
 * (a dialog not open, or not taking pointer events), so the read is retried.
 */
async function pickStandIn(node: Element, { unrendered, placed, closedRoots }: { unrendered: string; placed: string; closedRoots: string }): Promise<HTMLLabelElement | null> {
  if (!(node instanceof HTMLInputElement) || (node.type !== 'checkbox' && node.type !== 'radio') || node.matches(':disabled')) {
    return null;
  }
  const labels = [...(node.labels ?? [])];
  const root = node.getRootNode();
  if (labels.length === 0 || (!(root instanceof Document) && !(root instanceof ShadowRoot))) return null;
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
  const hasBox = ({ width, height }: DOMRect): boolean => width > 0 && height > 0;
  const centre = ({ left, top, width, height }: DOMRect): [number, number] => [left + width / 2, top + height / 2];
  const inside = (x: number, y: number, { left, top, right, bottom }: DOMRectReadOnly): boolean => x >= left && x <= right && y >= top && y <= bottom;
  // The parent a click's event path takes: a slotted node's slot, then up to a shadow root's host.
  const up = (element: Element): Element | null => {
    const parent = element.assignedSlot ?? element.parentElement;
    if (parent !== null) return parent;
    const elementRoot = element.getRootNode();
    return elementRoot instanceof ShadowRoot ? elementRoot.host : null;
  };
  const holds = (label: HTMLLabelElement, element: Element): boolean => {
    for (let at: Element | null = element; at !== null; at = up(at)) if (at === label) return true;
    return false;
  };
  // Whether a click on `element` presses a link or other control in the label before it reaches the label.
  const pressesInLabel = (label: HTMLLabelElement, element: Element): boolean => {
    for (let at: Element | null = element; at !== null && at !== label; at = up(at)) if (at.matches(INTERACTIVE)) return true;
    return false;
  };
  // The element a click at the point lands on. `elementsFromPoint` passes over a `display: contents`
  // link to its label, and a shadow root's `elementFromPoint` over a slotted one in Firefox, so the
  // read starts at the document and steps into shadow roots: open ones, the closed ones the engine's
  // init script recorded, and the closed ones that hold the control, which its own root and those
  // above it reach.
  const recorded: WeakMap<Element, ShadowRoot> | undefined = Reflect.get(globalThis, Symbol.for(closedRoots));
  const ownRoots: ShadowRoot[] = [];
  for (let at: Node = root; at instanceof ShadowRoot; at = at.host.getRootNode()) ownRoots.push(at);
  const shadowOf = (host: Element): ShadowRoot | null =>
    host.shadowRoot ?? recorded?.get(host) ?? ownRoots.find((own) => own.host === host) ?? null;
  const struck = (doc: Document, x: number, y: number): Element | null => {
    let at = doc.elementFromPoint(x, y);
    for (let within = at === null ? null : shadowOf(at); within !== null; within = at === null ? null : shadowOf(at)) {
      const inner = within.elementFromPoint(x, y);
      if (inner === null || inner === at) break;
      at = inner;
    }
    return at;
  };
  const ours = (hit: Element): boolean => hit === node || labels.some((label) => holds(label, hit));
  const topmost = (x: number, y: number): Element | undefined => root.elementsFromPoint(x, y).find(ours);
  // Whether a link or other control in the label is laid out over the point. A loading mask on top
  // now hides it from a hit test, but Playwright clicks the label once the mask goes and takes any
  // part of it as the target. A `display: contents` one is measured by its contents. In a document
  // without the closed-root record, a custom element with no open root counts, as a closed root
  // there may hold one.
  const covered = (label: HTMLLabelElement, x: number, y: number): boolean => {
    const range = label.ownerDocument.createRange();
    const at = (element: Element): boolean => {
      range.selectNodeContents(element);
      return [...element.getClientRects(), ...range.getClientRects()].some((rect) => inside(x, y, rect));
    };
    const blocks = (element: Element): boolean => {
      const shadow = shadowOf(element);
      const opaque = recorded === undefined && shadow === null && element.localName.includes('-');
      if (element !== node && (opaque || element.matches(INTERACTIVE)) && at(element)) return true;
      const slotted = element instanceof HTMLSlotElement ? element.assignedElements({ flatten: true }) : [];
      return [...(shadow?.children ?? []), ...slotted, ...element.children].some(blocks);
    };
    return [...label.children].some(blocks);
  };
  const accepts = (label: HTMLLabelElement, hit: Element, x: number, y: number): boolean => {
    if (!holds(label, hit) || pressesInLabel(label, hit) || covered(label, x, y)) return false;
    const landed = struck(label.ownerDocument, x, y);
    return landed === null || !holds(label, landed) || !pressesInLabel(label, landed);
  };
  const standIn = (label: HTMLLabelElement, x: number, y: number): HTMLLabelElement => {
    const rects = [label.getBoundingClientRect(), ...label.getClientRects()];
    const [left, top] = [Math.min(...rects.map((rect) => rect.left)), Math.min(...rects.map((rect) => rect.top))];
    const { borderLeftWidth, borderTopWidth } = getComputedStyle(label);
    const placement: Placement = {
      offset: { x: x - left, y: y - top },
      border: { left: Number.parseInt(borderLeftWidth, 10), top: Number.parseInt(borderTopWidth, 10) },
    };
    // Configurable, as a later pick of the same label records its own.
    Object.defineProperty(label, Symbol.for(placed), { value: placement, enumerable: false, configurable: true, writable: false });
    return label;
  };
  const overlap = (a: DOMRectReadOnly, b: DOMRectReadOnly): DOMRect => {
    const [left, top] = [Math.max(a.left, b.left), Math.max(a.top, b.top)];
    return new DOMRect(left, top, Math.max(0, Math.min(a.right, b.right) - left), Math.max(0, Math.min(a.bottom, b.bottom) - top));
  };
  const viewportOf = ({ ownerDocument: doc }: HTMLLabelElement): DOMRect => {
    const viewport = doc.scrollingElement ?? doc.documentElement;
    return new DOMRect(0, 0, viewport.clientWidth, viewport.clientHeight);
  };
  const pointIn = (label: HTMLLabelElement, view: DOMRectReadOnly): [number, number] | undefined => {
    const part = [...label.getClientRects(), label.getBoundingClientRect()].map((rect) => overlap(rect, view)).find(hasBox);
    return part === undefined ? undefined : centre(part);
  };
  const reachable = (label: HTMLLabelElement): Promise<DOMRectReadOnly> => {
    const doc = label.ownerDocument;
    const whole = viewportOf(label);
    const view = doc.defaultView;
    if (view === null || doc.visibilityState === 'hidden') return Promise.resolve(whole);
    // oxlint-disable-next-line no-underscore-dangle -- Playwright's name for its page clock, which keeps the native timers
    const timers = (view as ClockHost).__pwClock?.builtins ?? view;
    return new Promise((resolve) => {
      let done = false;
      const observer = new view.IntersectionObserver((entries) => finish(entries.at(-1)?.intersectionRect ?? whole));
      const finish = (rect: DOMRectReadOnly): void => {
        if (done) return;
        done = true;
        observer.disconnect();
        resolve(rect);
      };
      observer.observe(label);
      timers.requestAnimationFrame(() => {});
      timers.setTimeout(() => finish(whole), 100);
    });
  };
  // Instant, past a page's `scroll-behavior: smooth`, so the point below is not read mid-scroll.
  node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const box = node.getBoundingClientRect();
  if (hasBox(box)) {
    const [x, y] = centre(box);
    const hits = root.elementsFromPoint(x, y);
    const hit = hits.find(ours);
    const label = hit === undefined ? undefined : labels.find((own) => holds(own, hit));
    if (hit !== undefined && label !== undefined && inside(x, y, label.getBoundingClientRect())) {
      if (!accepts(label, hit, x, y)) return null;
      if (window.top === window || inside(x, y, await reachable(label))) return standIn(label, x, y);
    } else if (hits.includes(node)) {
      return null;
    }
  }
  const shown = labels.filter((label) => hasBox(label.getBoundingClientRect()) && label.checkVisibility({ visibilityProperty: true }));
  if (shown.length === 0) throw new Error(unrendered);
  let missed = false;
  for (const label of shown) {
    label.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    let point = window.top === window ? pointIn(label, viewportOf(label)) : undefined;
    let hit = point === undefined ? undefined : topmost(...point);
    if (hit === undefined) {
      point = pointIn(label, await reachable(label));
      hit = point === undefined ? undefined : topmost(...point);
    }
    if (point === undefined || hit === undefined) missed = true;
    else if (accepts(label, hit, ...point)) return standIn(label, ...point);
  }
  if (missed) throw new Error(unrendered);
  return null;
}

/**
 * Clicks a control with Playwright's actionability checks, through its own
 * label when `pickStandIn` names one. The checks then run on the label, so
 * anything else on top, such as a modal, still fails NOT_ACTIONABLE. The
 * choice is read again until the control or a label renders, within the
 * deadline.
 */
async function clickControl(
  target: ActionTarget,
  verb: 'tap' | 'check' | 'uncheck',
  options: { timeout: number; signal: AbortSignal; modifiers?: KeyModifier[] },
): Promise<void> {
  const { signal, ...click } = options;
  const deadline = new Deadline(options.timeout);
  const remaining = (): number => Math.max(1, deadline.remaining());
  let label: ElementHandle<HTMLLabelElement> | undefined;
  let firstRead = true;
  await pollCondition({
    deadline,
    signal,
    negated: false,
    evaluate: async () => {
      const first = firstRead;
      firstRead = false;
      try {
        const args = { unrendered: UNRENDERED, placed: PLACEMENT_KEY, closedRoots: CLOSED_SHADOW_ROOTS_KEY };
        const handle =
          target.kind === 'locator'
            ? await target.locator.evaluateHandle(pickStandIn, args, { timeout: remaining() })
            : await target.element.evaluateHandle(pickStandIn, args);
        const picked = handle.asElement() ?? undefined;
        if (picked === undefined) void handle.dispose().catch(() => undefined);
        else label = picked as ElementHandle<HTMLLabelElement>;
        return true;
      } catch (cause) {
        if (message(cause).includes(UNRENDERED)) return undefined;
        // A read after one that found nothing rendered times out only at the deadline, which ends the poll.
        if (!first && isPwTimeout(cause)) return undefined;
        throw cause;
      }
    },
    onTimeout: () =>
      new EngineError('NOT_ACTIONABLE', `${verb} did not become actionable in time: ${UNRENDERED}`, { retryable: false }),
  });
  // The operation abandons this call when cancelled; a read still in flight then must not lead to a click.
  if (label === undefined) {
    signal.throwIfAborted();
    await asActionable(target).click({ ...click, timeout: remaining() });
    return;
  }
  try {
    const position = await positionOf(label);
    signal.throwIfAborted();
    await label.click({ ...click, timeout: remaining(), position });
  } finally {
    void label.dispose().catch(() => undefined);
  }
}

/**
 * Which kind of radio a checkable element is, if any. A native radio can be
 * selected but never cleared by a click. An ARIA radio is clicked like any
 * control, as Playwright does: its script decides what a click does.
 */
function radioKind(element: ElementHandle<Element>): Promise<'native' | 'aria' | undefined> {
  return element.evaluate((node) => {
    if (node instanceof HTMLInputElement && node.type === 'radio') return 'native';
    return node.getAttribute('role') === 'radio' ? 'aria' : undefined;
  });
}

/**
 * Attaches files to a file input, or to a control that opens a native file
 * chooser when clicked, such as a button over a hidden input. A file input,
 * or a node inside a `<label>` for one, takes the files directly, as
 * Playwright retargets a label to its control. Anything else is clicked
 * with the chooser already awaited, and fails if no chooser opens. Every
 * step shares the operation's deadline, and a cancelled operation sets no
 * files, even when its chooser opens after the cancel. A path that does not
 * exist or sits under a directory the runner cannot search fails before
 * anything is clicked.
 */
async function uploadFiles(target: ActionTarget, files: Parameters<ElementHandle['setInputFiles']>[0], operation: ConnectionBudget): Promise<void> {
  const deadline = new Deadline(operation.timeoutMs);
  const remaining = (): number => Math.max(1, deadline.remaining());
  const element =
    target.kind === 'element' ? target.element : await target.locator.elementHandle({ timeout: operation.timeoutMs });
  try {
    if (await isFileInput(element)) {
      operation.signal.throwIfAborted();
      await element.setInputFiles(files, { timeout: remaining() });
      return;
    }
    const page = await targetPage(target);
    operation.signal.throwIfAborted();
    const opened = page.waitForEvent('filechooser', { timeout: remaining() });
    opened.catch(() => undefined);
    await element.click({ timeout: remaining() });
    const chooser = await opened.catch((cause: unknown) => {
      if (!isPwTimeout(cause)) throw cause;
      throw new EngineError('NOT_ACTIONABLE', 'upload clicked the control but it opened no file chooser', {
        retryable: false,
        cause,
      });
    });
    operation.signal.throwIfAborted();
    await chooser.setFiles(files, { timeout: remaining() });
  } finally {
    if (target.kind === 'locator') void element.dispose().catch(() => undefined);
  }
}

/** Whether an element is a file input, or labels one, so `setInputFiles` can take it directly. */
function isFileInput(element: ElementHandle<Element>): Promise<boolean> {
  return element.evaluate((node) => {
    const control = node instanceof HTMLInputElement ? node : node.closest('label')?.control;
    return control instanceof HTMLInputElement && control.type === 'file';
  });
}

/**
 * Dispatches one deterministic locator action onto a Playwright target with the
 * platform's own actionability checks. `lookup` resolves the second ref of a
 * drag; everything else needs only the target.
 */
export async function dispatchLocatorAction(
  target: ActionTarget,
  action: LocatorAction,
  operation: ConnectionBudget,
  lookup: (ref: NodeRef) => Promise<ActionTarget>,
): Promise<void> {
  const timeout = operation.timeoutMs;
  const locator = asActionable(target);
  switch (action.kind) {
    case 'tap':
      await clickControl(target, 'tap', { timeout, signal: operation.signal, ...heldKeys(action) });
      return;
    case 'doubleTap':
      await locator.dblclick({ timeout, ...heldKeys(action) });
      return;
    case 'multiTap':
      // One click sequence with a rising `detail`, as a person's triple click is.
      await locator.click({ clickCount: action.count, timeout, ...heldKeys(action) });
      return;
    case 'secondaryTap':
      await locator.click({ button: 'right', timeout, ...heldKeys(action) });
      return;
    case 'longPress':
      await locator.click({ timeout, delay: action.durationMs ?? DEFAULT_LONG_PRESS_MS });
      return;
    case 'fill':
      await locator.fill(action.value, { timeout });
      return;
    case 'clear':
      await locator.fill('', { timeout });
      return;
    case 'press':
      // Playwright spells keys as the contract grammar does; the harness has
      // already refused anything outside it, so the key is pressed as given.
      await locator.press(action.key, { timeout });
      return;
    case 'check':
    case 'uncheck':
      await setChecked(target, action.kind === 'check', operation);
      return;
    case 'focus':
      // ElementHandle.focus takes no timeout: the element is already resolved.
      if (target.kind === 'locator') await target.locator.focus({ timeout });
      else await target.element.focus();
      return;
    case 'blur':
      if (target.kind === 'locator') await target.locator.blur({ timeout });
      else {
        const attached = await target.element.evaluate((node) => {
          const view = node.ownerDocument.defaultView;
          if (!node.isConnected || view === null) return false;
          // Bypass instance overrides. Prototype overrides still apply in the page world.
          if (node instanceof view.HTMLElement) view.HTMLElement.prototype.blur.call(node);
          else if (node instanceof view.SVGElement) view.SVGElement.prototype.blur.call(node);
          else if (typeof view.MathMLElement === 'function' && node instanceof view.MathMLElement) {
            view.MathMLElement.prototype.blur.call(node);
          }
          return true;
        });
        if (!attached) throw new EngineError('NODE_STALE', 'element is detached', { retryable: true });
      }
      return;
    case 'hover':
      await locator.hover({ timeout });
      return;
    case 'scrollIntoView':
      await locator.scrollIntoViewIfNeeded({ timeout });
      return;
    case 'selectOption': {
      const value = action.value;
      if (typeof value === 'string') {
        await locator.selectOption({ label: value }, { timeout });
      } else if (value.index !== undefined) {
        await locator.selectOption({ index: value.index }, { timeout });
      } else if (value.value !== undefined) {
        await locator.selectOption({ value: value.value }, { timeout });
      } else {
        await locator.selectOption({ label: value.label }, { timeout });
      }
      return;
    }
    case 'setInputFiles':
      for (const file of action.paths) {
        const stats = statPath(file);
        if (stats instanceof Error) throw new TestError('INVALID_ARGUMENT', `setInputFiles path does not exist or is under a directory the runner cannot search: ${stats.message}`);
      }
      await uploadFiles(target, [...action.paths], operation);
      return;
    case 'setInputFilePayloads': {
      const files = action.files.map((file) => ({
        ...file, buffer: Buffer.from(file.buffer.buffer, file.buffer.byteOffset, file.buffer.byteLength),
      }));
      await uploadFiles(target, files, operation);
      return;
    }
    case 'dragTo': {
      const other = await lookup(action.target);
      operation.signal.throwIfAborted();
      // Playwright's own drag when both sides are locators: it waits for
      // actionability on each and reports better failures than a pointer
      // sequence can. Anything else - an observed reference on either side -
      // is dragged with the pointer.
      if (target.kind === 'locator' && other.kind === 'locator') {
        await target.locator.dragTo(other.locator, { timeout });
      } else {
        await performPointerDrag(target, other, timeout);
      }
      return;
    }
    case 'swipe':
      // The agent's node scroll and `screen` swipes both arrive here: a wheel
      // gesture over the node, sized by its own box.
      await performElementSwipe(target, action.direction, action.momentum ?? 'none', timeout);
      return;
    case 'scrollTo':
      await scrollToEdge(await targetPage(target), target, action.edge, operation);
      return;
  }
}

/**
 * Dispatches one pointer action at a viewport point with nothing resolved
 * behind it: no actionability wait, because there is no element to wait on,
 * and the page decides what the gesture lands on, as it does for a person.
 */
export async function dispatchPointerAction(
  page: Page,
  at: ViewportPoint,
  action: PointerAction,
  signal?: AbortSignal,
): Promise<void> {
  const { mouse } = page;
  const point = nearestPixel(at);
  switch (action.kind) {
    case 'tap':
      await mouse.click(point.x, point.y);
      return;
    case 'doubleTap':
      await mouse.dblclick(point.x, point.y);
      return;
    case 'secondaryTap':
      await mouse.click(point.x, point.y, { button: 'right' });
      return;
    case 'longPress':
      await mouse.click(point.x, point.y, { delay: action.durationMs ?? DEFAULT_LONG_PRESS_MS });
      return;
    case 'hover':
      await mouse.move(point.x, point.y);
      return;
    case 'dragTo':
      await performPointDrag(mouse, point, action.target, undefined, signal);
      return;
    case 'swipeTo':
      // A swipe along a path is a pointer drag on a document platform.
      await performPointDrag(mouse, point, action.target, action.durationMs, signal);
      return;
    case 'swipe':
      // The pointer moves to the point first so the scrollable under it receives the wheel.
      await mouse.move(point.x, point.y);
      await performViewportSwipe(page, action.direction, action.momentum ?? 'none');
      return;
  }
}

/**
 * An input operation the operation deadline cut off: Playwright never
 * answered, so whether the input reached the page is unknown, and it must not
 * be repeated blindly.
 */
function inputCutOff(cause: unknown, label: string): EngineError | undefined {
  if (!(cause instanceof EngineError) || cause.code !== 'OPERATION_TIMEOUT') return undefined;
  return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label} timed out before the page answered; its input may have been dispatched`, {
    retryable: false,
    cause,
  });
}

/** Translates the failure of an input operation with no element behind it: a pointer action at a point, or a keystroke. */
export function classifyInputError(cause: unknown, label: string): Error {
  return inputCutOff(cause, label) ?? translatePwError(cause, label);
}

/**
 * Whether a failure of this action may carry the value it was given. A
 * sensitive fill's plaintext must never leave the engine: its message is
 * scrubbed and the raw Playwright error - whose stack the report would
 * otherwise print - is not attached as a cause.
 */
function isSensitive(action: LocatorAction): action is LocatorAction & { kind: 'fill'; sensitive: true } {
  return action.kind === 'fill' && action.sensitive;
}

/** Scrubs a sensitive fill value out of text that is about to leave the engine. */
function redactSensitive(text: string, action: LocatorAction): string {
  if (!isSensitive(action) || action.value.length === 0) return text;
  return text.replaceAll(action.value, '[redacted]');
}

/** A call-log line naming what kept a node from being acted on: an element over it, or a state it never reached. */
const BLOCKER_PATTERN = /^element is (?:not (?:visible|enabled|stable|editable)|outside of the viewport)$| intercepts pointer events$/i;

/**
 * A fractional timeout in the headline Playwright writes for an API call,
 * `<call>: Timeout <ms>ms exceeded`. `scrollIntoViewIfNeeded` on a locator
 * resolves the element first and hands the element call the time left on a
 * float clock, which its timeout error prints as is:
 * `Timeout 1622.4099999999999ms`. Only the headline matches: the call log
 * below it quotes page text and locators.
 */
const FRACTIONAL_TIMEOUT_PATTERN = /^([\w.]+: Timeout )(\d+\.\d+)(ms exceeded)/;

/**
 * A Playwright timeout's text with the fractional timeout in its headline
 * rounded up to whole milliseconds.
 */
function roundTimeoutHeadline(text: string): string {
  return text.replace(
    FRACTIONAL_TIMEOUT_PATTERN,
    (_match, head: string, ms: string, tail: string) => `${head}${Math.ceil(Number(ms))}${tail}`,
  );
}

/**
 * Playwright's timeout cut to its headline and the last blocker its call log
 * names: `<div data-popover>… intercepts pointer events` says what to close,
 * where the whole log repeats it once per retry, thousands of characters a
 * report prints and the agent pays for as model input. A log without a
 * blocker is kept whole.
 */
function actionabilitySummary(text: string): string {
  const [headline = text, ...log] = text.split('\n');
  const blocker = log
    .map((line) => line.trim().replace(/^- /, ''))
    .findLast((line) => BLOCKER_PATTERN.test(line));
  return blocker === undefined ? text : `${headline} ${blocker}`;
}

/**
 * Classifies a failed action onto the error contract (see the table above
 * `POST_DISPATCH_PATTERN` in support.ts): stale, not actionable, possibly
 * committed, or an engine fault. A strict mode violation is a located match
 * that turned ambiguous: stale like a detached one before any input, so the
 * runner locates again and reports the ambiguity or acts on the one match
 * left; possibly committed once input went out, as the second side of a drag
 * resolves after the press.
 */
export function classifyActionError(rawCause: unknown, action: LocatorAction): Error {
  // `scrollTo` reports its own budget with the reason it ran out, which core
  // quotes; a scroll toward an edge is safe to repeat, so it is not input to guard.
  if (action.kind === 'scrollTo' && rawCause instanceof EngineError) return rawCause;
  const cut = inputCutOff(rawCause, action.kind);
  if (cut !== undefined) return cut;
  if (isClassified(rawCause)) return rawCause;
  const text = redactSensitive(message(rawCause), action);
  const cause = isSensitive(action) ? undefined : rawCause;
  // A selector the engine cannot parse says nothing about the element, so it is decided before every message-shaped branch: a selector that happens to contain "not found" or "not editable" is not read as stale or unactionable.
  if (isSelectorParseError(rawCause)) {
    return new TestError('INVALID_LOCATOR', `${action.kind} failed: ${text}`, cause === undefined ? {} : { cause });
  }
  if (/strict mode violation/i.test(text)) {
    if (POST_DISPATCH_PATTERN.test(text)) {
      return new EngineError(
        'ACTION_MAY_HAVE_COMMITTED',
        `${action.kind} matched more than one element after its input was dispatched: ${text}`,
        { retryable: false, cause },
      );
    }
    return new EngineError('NODE_STALE', text, { retryable: true, cause });
  }
  if (DETACHED_PATTERN.test(text)) {
    return new EngineError('NODE_STALE', text, { retryable: true, cause });
  }
  if (/Timeout .*exceeded/i.test(text) || isPwTimeout(rawCause)) {
    if (POST_DISPATCH_PATTERN.test(text)) {
      return new EngineError(
        'ACTION_MAY_HAVE_COMMITTED',
        `${action.kind} timed out after its input was dispatched: ${text}`,
        { retryable: false, cause },
      );
    }
    // Rounded after redaction, and only on Playwright's own timeout: page
    // text that merely reads like one keeps its digits.
    const shown = isPwTimeout(rawCause) ? roundTimeoutHeadline(text) : text;
    return new EngineError(
      'NOT_ACTIONABLE',
      `${action.kind} did not become actionable in time: ${actionabilitySummary(shown)}`,
      { retryable: false, cause },
    );
  }
  if (/not an? <?(input|checkbox|radio|select)|not editable|not checkable/i.test(text)) {
    return new EngineError('NOT_ACTIONABLE', text, { retryable: false, cause });
  }
  return new EngineError('ENGINE_FAILURE', text, { retryable: false, cause });
}
