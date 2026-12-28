/** What the masks cover: how many elements, and where each one is. */
export interface MaskState {
  readonly count: number;
  /** The masked elements' boxes in the viewport, as one comparable string. */
  readonly boxes: string;
  /** Whether the masks were in place, whole, on top, and over every element: false once their document is gone, or the page took one away. */
  readonly placed: boolean;
  /** How many of the extra elements were covered, each still in this document. */
  readonly extra?: number;
  /** The covered extra elements' boxes in the viewport, as one comparable string. */
  readonly extraBoxes?: string;
}

interface RemovedMasks {
  readonly whole: boolean;
  readonly extraBoxes: string;
}

/** Elements to cover beside the ones `selector` matches, in their own color, left out of `count` and `boxes`. */
export interface ExtraMasks {
  readonly elements: readonly Element[];
  readonly color: string;
}

/**
 * Paints a black box over every element `selector` matches in the document
 * and in each open shadow root, hides the text caret, and stops animations:
 * a finite one jumps to its end, an endless one holds before its start and
 * delay, drawn without the animation, so a field an animation
 * moves stays under the box measured for it. A scroll-driven one keeps the
 * progress its scroller gives it. Removing the masks lets an endless one go on
 * from where it was, still under the page's `animation-play-state`. Each of
 * `extra`'s elements still in this document is covered in its color too,
 * measured the same way. A box over an element in a fixed-position subtree is
 * fixed to the viewport, and any other box sits on the document, cut to the
 * part of it the page can scroll to, so it stays over its element in a capture
 * that reaches past the viewport.
 */
export function placeMasks(selector: string, extra?: ExtraMasks): MaskState {
  const earlier = (globalThis as { e2eRemoveMasks?: () => boolean }).e2eRemoveMasks;
  if (typeof earlier === 'function') earlier();
  const elements: Element[] = [];
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const caret = new CSSStyleSheet();
  caret.replaceSync([
    '* { caret-color: transparent !important; } :is(*, #e2e#e2e#e2e) { caret-color: transparent !important; }',
    '[data-e2e-mask]::backdrop { display: none !important; } [data-e2e-mask]:is(*, #e2e#e2e#e2e)::backdrop { display: none !important; }',
  ].join(' '));
  const rawShadowRoot: ((this: Element) => ShadowRoot | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawRect = Element.prototype.getBoundingClientRect;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawParentNode: ((this: Node) => ParentNode | null) | undefined = Object.getOwnPropertyDescriptor(Node.prototype, 'parentNode')?.get;
  const rawAssignedSlot: ((this: Element) => HTMLSlotElement | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'assignedSlot')?.get;
  const rawConnected: ((this: Node) => boolean) | undefined = Object.getOwnPropertyDescriptor(Node.prototype, 'isConnected')?.get;
  const rawOwnerDocument: ((this: Node) => Document | null) | undefined = Object.getOwnPropertyDescriptor(Node.prototype, 'ownerDocument')?.get;
  const rawSetAttribute = Element.prototype.setAttribute;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? closed?.get(el) ?? null;
  const styleOf = (el: Element): CSSStyleDeclaration | undefined => {
    for (let proto: object | null = Reflect.getPrototypeOf(el); proto !== null; proto = Reflect.getPrototypeOf(proto)) {
      const get: ((this: Element) => CSSStyleDeclaration) | undefined = Object.getOwnPropertyDescriptor(proto, 'style')?.get;
      if (get !== undefined) return get.call(el);
    }
    return undefined;
  };
  const adopted: (Document | ShadowRoot)[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    adopted.push(root);
    elements.push(...root.querySelectorAll(selector));
    for (const element of root.querySelectorAll('*')) {
      const shadow = shadowOf(element);
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);

  const held: { readonly animation: Animation; readonly time: CSSNumberish | null; readonly rate: number; readonly fill?: { readonly effect: AnimationEffect; readonly mode: FillMode } }[] = [];
  const inline: { readonly element: Element; readonly style: CSSStyleDeclaration; readonly value: string; readonly text: string; readonly written: string | null }[] = [];
  const layer = document.createElement('div');
  const undo = (measure?: () => void): void => {
    for (const root of adopted) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sheet) => sheet !== caret);
    for (const { element, style, value, text, written } of inline) {
      const untouched = rawGetAttribute.call(element, 'style') === written;
      if (style.getPropertyValue('caret-color') === 'transparent' && style.getPropertyPriority('caret-color') === 'important') style.setProperty('caret-color', value, 'important');
      if (untouched && rawGetAttribute.call(element, 'style') !== text) rawSetAttribute.call(element, 'style', text);
    }
    layer.remove();
    try {
      measure?.();
    } finally {
      for (const { animation, time, rate, fill } of held) {
        try {
          if (fill !== undefined) fill.effect.updateTiming({ fill: fill.mode });
          animation.playbackRate = rate;
          if (time !== null) animation.currentTime = time;
        } catch {
        }
      }
    }
  };
  try {
    for (const root of adopted) root.adoptedStyleSheets = [...root.adoptedStyleSheets, caret];
    for (const root of adopted) {
      for (const element of root.querySelectorAll('[style]')) {
        const style = styleOf(element);
        if (style === undefined) continue;
        const value = style.getPropertyValue('caret-color');
        if (style.getPropertyPriority('caret-color') !== 'important' || value === 'transparent') continue;
        const text = rawGetAttribute.call(element, 'style') ?? '';
        style.setProperty('caret-color', 'transparent', 'important');
        inline.push({ element, style, value, text, written: rawGetAttribute.call(element, 'style') });
      }
    }
    const animations = new Set<Animation>();
    for (const root of adopted) {
      for (const animation of root.getAnimations()) animations.add(animation);
    }
    for (const animation of animations) {
      if (animation.effect === null || animation.playbackRate === 0) continue;
      if (typeof ScrollTimeline === 'function' && animation.timeline instanceof ScrollTimeline) continue;
      const end = animation.effect.getComputedTiming().endTime;
      try {
        if (Number.isFinite(Number(end))) {
          animation.finish();
        } else {
          const time = animation.currentTime;
          const start = animation.startTime;
          if (animation.pending && start !== null && animation.playState !== 'paused') animation.startTime = start;
          const { effect } = animation;
          const { delay = 0, fill = 'auto' } = effect.getTiming();
          if (fill === 'backwards' || fill === 'both') {
            held.push({ animation, time, rate: animation.playbackRate, fill: { effect, mode: fill } });
            effect.updateTiming({ fill: 'none' });
          } else {
            held.push({ animation, time, rate: animation.playbackRate });
          }
          animation.currentTime = Math.min(0, delay) - 1;
          animation.playbackRate = 0;
        }
      } catch {
      }
    }

    const important = (declarations: readonly string[]): string => declarations.map((declaration) => `${declaration} !important;`).join(' ');
    const candidates = extra?.elements ?? [];
    const covers = elements.length > 0 || candidates.length > 0;
    const popover = covers && typeof layer.showPopover === 'function';
    if (popover) {
      layer.popover = 'manual';
      layer.setAttribute('data-e2e-mask', '');
    }
    const plain = ['all: initial', 'display: block', 'margin: 0', 'border: 0', 'padding: 0', 'opacity: 1', 'visibility: visible'];
    layer.style.cssText = important([...plain, 'position: absolute', 'left: 0', 'top: 0', 'width: 100%', 'height: 100%', 'background: transparent', 'overflow: visible', 'z-index: 2147483647', 'pointer-events: none']);
    const page = document.createElement('div');
    layer.append(page);
    document.documentElement.append(layer);
    let covered = true;
    if (popover) {
      layer.showPopover();
    } else if (covers) {
      try {
        covered = document.querySelector('dialog:modal, :fullscreen') === null;
      } catch {
        covered = false;
      }
    }
    const extras = candidates.filter((element) => (rawConnected?.call(element) ?? element.isConnected) && (rawOwnerDocument?.call(element) ?? element.ownerDocument) === document);
    const zoom = (layer as { readonly currentCSSZoom?: number }).currentCSSZoom ?? 1;
    const root = document.scrollingElement ?? document.documentElement;
    const { clientWidth, clientHeight, scrollWidth, scrollHeight } = root;
    const span = { left: clientWidth - scrollWidth, top: clientHeight - scrollHeight, width: 2 * scrollWidth - clientWidth, height: 2 * scrollHeight - clientHeight };
    page.style.cssText = important([...plain, 'position: absolute', `left: ${span.left / zoom}px`, `top: ${span.top / zoom}px`, `width: ${span.width / zoom}px`, `height: ${span.height / zoom}px`, 'overflow: clip']);
    const clip = page.getBoundingClientRect();
    covered &&= !covers || clip.width >= span.width - 1 && clip.height >= span.height - 1 && clip.left <= 1 && clip.top <= 1 && clip.right >= clientWidth - 1 && clip.bottom >= clientHeight - 1;
    const rawStyle = getComputedStyle;
    const rawMatches = Element.prototype.matches;
    const inTopLayer = (node: Element): boolean => [':modal', ':popover-open', ':fullscreen'].some((pseudo) => {
      try {
        return rawMatches.call(node, pseudo);
      } catch {
        return false;
      }
    });
    const fixesDescendants = (node: Element, style: CSSStyleDeclaration): boolean => {
      const isRoot = node === document.documentElement;
      const values = [style.transform, style.translate, style.rotate, style.scale, style.perspective, style.getPropertyValue('offset-path'), ...(isRoot ? [] : [style.filter, style.getPropertyValue('backdrop-filter')])];
      return values.some((value) => typeof value === 'string' && value !== '' && value !== 'none')
        || /\b(?:layout|paint|strict|content)\b/.test(style.contain)
        || /^(?:auto|hidden)$/.test(style.getPropertyValue('content-visibility'))
        || (isRoot ? /\b(?:transform|translate|rotate|scale|perspective|offset-path)\b/ : /\b(?:transform|translate|rotate|scale|perspective|offset-path|filter|backdrop-filter)\b/).test(style.willChange)
        || /size/.test(style.getPropertyValue('container-type'));
    };
    const layoutParent = (node: Element): Element | null => {
      const parent = rawParentNode === undefined ? node.parentNode : rawParentNode.call(node);
      const hidden = parent instanceof Element ? closed?.get(parent) : undefined;
      const slot = (rawAssignedSlot === undefined ? node.assignedSlot : rawAssignedSlot.call(node))
        ?? (hidden === undefined ? undefined : [...hidden.querySelectorAll('slot')].find((each) => each.assignedNodes().includes(node)));
      if (slot !== undefined && slot !== null) return slot;
      if (parent instanceof ShadowRoot) return parent.host;
      return parent instanceof Element ? parent : null;
    };
    const pinned = (element: Element): boolean => {
      let fixed = false;
      for (let node: Element | null = element; node !== null; node = layoutParent(node)) {
        const style = rawStyle(node);
        if (node !== element && fixesDescendants(node, style)) fixed = false;
        if (style.position === 'fixed') fixed = true;
        if (inTopLayer(node)) return fixed;
      }
      return fixed;
    };
    const rectOf = (element: Element): string => {
      const { x, y, width, height } = rawRect.call(element);
      return [x, y, width, height].map(Math.round).join(',');
    };
    const boxes: string[] = [];
    const cover = (element: Element, color: string): void => {
      const rect = rawRect.call(element);
      const fixed = pinned(element);
      const left = fixed ? rect.left : Math.max(rect.left, clip.left);
      const top = fixed ? rect.top : Math.max(rect.top, clip.top);
      const right = fixed ? rect.right : Math.min(rect.right, clip.right);
      const bottom = fixed ? rect.bottom : Math.min(rect.bottom, clip.bottom);
      if (right <= left || bottom <= top) return;
      const origin = fixed ? { left: 0, top: 0 } : clip;
      const box = document.createElement('div');
      box.style.cssText = important([...plain, `position: ${fixed ? 'fixed' : 'absolute'}`, `left: ${(left - origin.left) / zoom}px`, `top: ${(top - origin.top) / zoom}px`, `width: ${(right - left) / zoom}px`, `height: ${(bottom - top) / zoom}px`, `background: ${color}`]);
      (fixed ? layer : page).append(box);
      const drawn = box.getBoundingClientRect();
      covered &&= drawn.left <= left + 1 && drawn.top <= top + 1 && drawn.right >= right - 1 && drawn.bottom >= bottom - 1;
    };
    for (const element of elements) {
      boxes.push(rectOf(element));
      cover(element, '#000000');
    }
    const color = extra !== undefined && /^#[0-9a-f]{6}$/i.test(extra.color) ? extra.color : '#000000';
    for (const element of extras) cover(element, color);
    const extraBoxes = extras.map(rectOf).join(';');
    const painted = layer.outerHTML;
    Reflect.set(globalThis, 'e2eRemoveMasks', (measure?: () => void): RemovedMasks => {
      const whole = layer.parentNode === document.documentElement && (!popover || layer.matches(':popover-open')) && layer.outerHTML === painted;
      Reflect.deleteProperty(globalThis, 'e2eRemoveMasks');
      const after = extras.map(rectOf).join(';');
      undo(measure);
      return { whole, extraBoxes: after };
    });
    return { count: elements.length, boxes: boxes.join(';'), placed: covered, ...(extra === undefined ? {} : { extra: extras.length, extraBoxes }) };
  } catch (cause) {
    undo();
    throw cause;
  }
}

/** Takes the masks away, and says what `selector` matches now: an element that appeared or moved since was not under one. */
export function removeMasks(selector: string): MaskState {
  const remove = (globalThis as { e2eRemoveMasks?: (measure: () => void) => RemovedMasks }).e2eRemoveMasks;
  const boxes: string[] = [];
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const rawShadowRoot: ((this: Element) => ShadowRoot | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawRect = Element.prototype.getBoundingClientRect;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? closed?.get(el) ?? null;
  const visit = (root: Document | ShadowRoot): void => {
    for (const element of root.querySelectorAll(selector)) {
      const { x, y, width, height } = rawRect.call(element);
      boxes.push([x, y, width, height].map(Math.round).join(','));
    }
    for (const element of root.querySelectorAll('*')) {
      const shadow = shadowOf(element);
      if (shadow !== null) visit(shadow);
    }
  };
  let measured = false;
  const measure = (): void => {
    if (measured) return;
    measured = true;
    visit(document);
  };
  const removed = typeof remove === 'function' ? remove(measure) : undefined;
  measure();
  return { count: boxes.length, boxes: boxes.join(';'), placed: removed?.whole === true, ...(removed === undefined ? {} : { extraBoxes: removed.extraBoxes }) };
}

