/**
 * The page-side half of `scrollTo`, as `@e2e-dev/web`'s `scroll-to.ts` runs
 * it: one jump of a container toward an edge per call, and the container
 * kept between calls (by a key the engine picks for the action) so a located
 * row that unmounts while the list grows does not lose it. `page-lib.ts`
 * sends the function as source text (`toString()`), so it stays
 * self-contained: no imports beyond types, nothing referenced outside its
 * body but its arguments.
 */

/** A scroll edge. */
export type Edge = 'top' | 'bottom' | 'left' | 'right';

/**
 * One jump: `settled` when it moved nothing and the container still held that
 * end, with the same extent, after the next rendered frame; `moved` when it
 * moved or the end did; `detached` when the container left the document;
 * `none` when nothing scrolls along the edge's axis. `from` is the scrollable
 * extent before the jump, `extent` the one after.
 */
export interface JumpAnswer {
  readonly state: 'settled' | 'moved' | 'detached' | 'none';
  readonly from: number;
  readonly extent: number;
}

/**
 * Jumps the container of `start` to `edge` once and reads where it held after
 * a rendered frame. The container is `start` or its nearest ancestor that
 * scrolls along the edge's axis (across slots and open and closed shadow
 * roots); with `fromCenter` (the page itself), the page when it scrolls, else
 * (an app shell whose page does not scroll) the scroller under the viewport's
 * centre. It is found on the first call for `key` and kept for the next ones.
 */
export function scrollJump(start: () => Element, edge: Edge, fromCenter: boolean, key: string, closedRoots: WeakMap<Element, ShadowRoot> | undefined): Promise<JumpAnswer> {
  const MAX_KEYS = 32;
  const store = ((globalThis as Record<symbol, unknown>)[Symbol.for('e2e.scrollTo')] ??= new Map()) as Map<string, WeakRef<Element> | null>;
  for (const [keptKey, ref] of store) {
    if (keptKey === key) continue;
    const el = ref?.deref();
    if (ref === null || el === undefined || !el.isConnected) store.delete(keptKey);
  }
  const vertical = edge === 'top' || edge === 'bottom';
  let container: Element | null | undefined;
  if (store.has(key)) {
    const kept = store.get(key) ?? null;
    // Refresh recency so an active multi-jump scroll is never evicted.
    store.delete(key);
    store.set(key, kept);
    container = kept === null ? null : kept.deref();
    if (container === undefined || (container !== null && !container.isConnected)) {
      store.delete(key);
      return Promise.resolve({ state: 'detached', from: 0, extent: 0 });
    }
  } else {
    container = find(start());
    while (store.size >= MAX_KEYS) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
    store.set(key, container === null ? null : new WeakRef(container));
  }
  if (container === null) {
    store.delete(key);
    return Promise.resolve({ state: 'none', from: 0, extent: 0 });
  }
  const scroller = container;
  const view = scroller.ownerDocument.defaultView ?? window;
  // Under `browser.clock` the window's own timers are fake and may be paused: the clock keeps the native ones.
  const clock = Reflect.get(view, Symbol.for('e2e.bidi.clock')) as { natives?: Pick<Window, 'requestAnimationFrame' | 'setTimeout'> } | undefined;
  const timers = clock?.natives ?? view;
  const extentOf = (): number => (vertical ? scroller.scrollHeight : scroller.scrollWidth);
  const offsetOf = (): number => (vertical ? scroller.scrollTop : scroller.scrollLeft);
  const before = offsetOf();
  // Past the end on purpose: the browser clamps the offset, and the sign covers a container whose offsets run negative
  // (right-to-left, column-reverse). `instant` overrides `scroll-behavior: smooth`, so the offset is read where it landed.
  const far = extentOf();
  const offset = edge === 'top' || edge === 'left' ? -far : far;
  scroller.scrollTo(vertical ? { top: offset, behavior: 'instant' } : { left: offset, behavior: 'instant' });
  const extent = extentOf();
  const landed = offsetOf();
  // Content that loads at the end grows the extent; a scroll handler that pulls the container back moves the offset.
  const read = (): JumpAnswer => {
    const settled = landed === before && extentOf() === extent && offsetOf() === landed;
    if (settled) store.delete(key);
    return { state: settled ? 'settled' : 'moved', from: far, extent: extentOf() };
  };
  if (scroller.ownerDocument.visibilityState === 'hidden') return Promise.resolve(read());
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve(read());
    };
    timers.requestAnimationFrame(() => timers.setTimeout(finish, 0));
    // A frame out of view (a cross-origin iframe) renders none.
    timers.setTimeout(finish, 100);
  });

  /** The element a scroll toward the edge moves, from `from`; null when nothing does. */
  function find(from: Element): Element | null {
    const doc = from.ownerDocument;
    const win = doc.defaultView ?? window;
    const scrolling = doc.scrollingElement ?? doc.documentElement;
    const overflowOf = (style: CSSStyleDeclaration): string => (vertical ? style.overflowY : style.overflowX);
    // Any containment stops the body's overflow from reaching the viewport: `contain`, and a container type other than
    // `scroll-state`, which applies it without showing in `contain`.
    const contained = (style: CSSStyleDeclaration): boolean => style.contain !== 'none' || (style.containerType ?? 'normal').split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');
    // The viewport takes the root element's overflow, or the body's when the root's is visible on both axes and neither
    // has containment; the body then does not scroll itself.
    const rootStyle = win.getComputedStyle(doc.documentElement);
    const bodyStyle = doc.body === null ? undefined : win.getComputedStyle(doc.body);
    const bodyGivesOverflow = bodyStyle !== undefined && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible' && !contained(rootStyle) && !contained(bodyStyle);
    const viewportScrolls = (): boolean => {
      const overflow = overflowOf(bodyGivesOverflow && bodyStyle !== undefined ? bodyStyle : rootStyle);
      return overflow !== 'hidden' && overflow !== 'clip';
    };
    const scrolls = (element: Element): boolean => {
      const room = vertical ? element.scrollHeight - element.clientHeight : element.scrollWidth - element.clientWidth;
      if (room < 1) return false;
      if (element === scrolling) return viewportScrolls();
      if (element === doc.body && bodyGivesOverflow) return false;
      const overflow = overflowOf(win.getComputedStyle(element));
      return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
    };
    // A closed shadow root hides its slots from `assignedSlot`; the registry of closed roots finds them.
    const slotOf = (element: Element): Element | null => {
      if (element.assignedSlot !== null) return element.assignedSlot;
      const root = element.parentElement === null ? undefined : closedRoots?.get(element.parentElement);
      return root === undefined ? null : ([...root.querySelectorAll('slot')].find((slot) => slot.assignedNodes().includes(element)) ?? null);
    };
    const parentOf = (element: Element): Element | null => {
      const slot = slotOf(element);
      if (slot !== null) return slot;
      if (element.parentElement !== null) return element.parentElement;
      const parent = element.parentNode;
      // A shadow root by its node type: a page can replace the global `ShadowRoot`.
      return parent !== null && parent.nodeType === 11 && 'host' in parent ? (parent as ShadowRoot).host : null;
    };
    let at: Element | null = from;
    // The page itself is the page when it scrolls along the axis; an inner pane under the centre is scrolled only through a locator.
    if (fromCenter && scrolls(scrolling)) return scrolling;
    if (fromCenter) {
      // The element under the viewport's centre, inside open and closed shadow roots. A frame there is not entered.
      const x = win.innerWidth / 2;
      const y = win.innerHeight / 2;
      at = doc.elementFromPoint(x, y);
      while (at !== null) {
        const root: ShadowRoot | null | undefined = at.shadowRoot ?? closedRoots?.get(at);
        const inner = root?.elementFromPoint(x, y) ?? null;
        if (inner === null || inner === at) break;
        at = inner;
      }
    }
    for (let element = at; element !== null; element = parentOf(element)) {
      if (scrolls(element)) return element;
      if (element === scrolling) break;
    }
    return scrolls(scrolling) ? scrolling : null;
  }
}
