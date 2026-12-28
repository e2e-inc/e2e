import { ConfigurationError, EngineError, withTimeout } from '@e2e-dev/core/engine';
import type { Session } from '@e2e-dev/dom/cdp';
import { isDisconnectedError, isNavigationRaceError, translateCdpError } from './errors.ts';
import { newObjectGroup } from './page.ts';

function prepareFieldMask(install: typeof installFieldMask) {
  let mask: ReturnType<typeof installFieldMask> | undefined;
  let stopped = false;
  return (stop: boolean, capturing: boolean) => {
    if (stop) {
      stopped = true;
      return mask?.(true, false) ?? null;
    }
    if (stopped) return false;
    mask ??= install();
    return mask(false, capturing);
  };
}

function installFieldMask() {
  const sheet = new CSSStyleSheet();
  const selector = 'input, textarea, select';
  const picker = CSS.supports('selector(select::picker(select))');
  const targets = picker ? `${selector}, select::picker(select)` : selector;
  sheet.replaceSync(`${targets} { opacity: 0 !important; }`);
  const rule = sheet.cssRules[0]!.cssText;
  let failure: string | false | null = null;

  const nativeContains = (element: Element, other: Element | null) => Element.prototype.contains.call(element, other);
  const nativeBounds = (element: Element) => Element.prototype.getBoundingClientRect.call(element);
  const nativeParent = (element: Element): Element | null => Reflect.get(Element.prototype, 'parentElement', element);

  const cancelFade = (field: Element) => {
    for (const animation of field.getAnimations()) {
      if (animation instanceof CSSTransition && animation.transitionProperty === 'opacity') animation.cancel();
    }
  };

  const overlap = (a: DOMRect, b: DOMRect) => {
    const left = Math.max(a.left, b.left, 0);
    const right = Math.min(a.right, b.right, innerWidth);
    const top = Math.max(a.top, b.top, 0);
    const bottom = Math.min(a.bottom, b.bottom, innerHeight);
    if (left >= right || top >= bottom) return;
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  };
  const inView = (r: DOMRect) => r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  const fields = Array.from(document.querySelectorAll(selector), field => ({ field, rect: nativeBounds(field) }))
    .filter(({ rect }) => inView(rect));
  const stacking = (target: Element, field: Element) => {
    const order: number[] = [];
    for (let node: Element | null = target; node && !nativeContains(node, field); node = nativeParent(node)) order.push(Number(getComputedStyle(node).zIndex) || 0);
    return order.join();
  };
  const overlaps: { target: Element; field: Element; order: string }[] = [];
  for (const target of fields.length ? document.querySelectorAll('body *') : []) {
    if (Element.prototype.matches.call(target, selector)) continue;
    const box = nativeBounds(target);
    if (!inView(box)) continue;
    for (const { field, rect } of fields) {
      const point = overlap(box, rect);
      if (!point || nativeContains(target, field)) continue;
      if (nativeContains(target, document.elementFromPoint(point.x, point.y))) overlaps.push({ target, field, order: stacking(target, field) });
    }
  }

  const layers: Animation[] = [];
  const preserveTargets = () => {
    for (const layer of layers.splice(0)) layer.cancel();
    for (const { target, field, order } of overlaps) {
      const point = overlap(nativeBounds(target), nativeBounds(field));
      if (!point || document.elementFromPoint(point.x, point.y) !== field) continue;
      if (stacking(target, field) !== order) continue;
      for (let node: Element | null = target; node && !nativeContains(node, field); node = nativeParent(node)) {
        const liftInPlace = { isolation: ['isolate', 'isolate'], zIndex: ['1', '1'] };
        const layer = Element.prototype.animate.call(node, liftInPlace, { fill: 'both' });
        layer.finish();
        if (nativeContains(target, document.elementFromPoint(point.x, point.y))) {
          layers.push(layer);
          break;
        }
        layer.cancel();
      }
    }
  };

  const inspect = () => {
    if (!document.adoptedStyleSheets.includes(sheet) || sheet.disabled || sheet.cssRules.length !== 1 || sheet.cssRules[0]?.cssText !== rule) return 'The mask stylesheet changed';
    if (document.querySelector('iframe, frame, object, embed, fencedframe')) return 'The page contains embedded content';
    if (document.querySelector(':active-view-transition')) return 'A view transition is active';
    for (const field of document.querySelectorAll(selector)) {
      if (picker && field instanceof HTMLSelectElement) {
        const dropdown = field.size === 1 || (field.size === 0 && !field.multiple);
        if (dropdown && getComputedStyle(field, '::picker(select)').opacity !== '0') return 'A select picker is visible';
      }
      if (getComputedStyle(field).opacity !== '0') {
        cancelFade(field);
        if (getComputedStyle(field).opacity !== '0') return 'A form control overrides the mask';
      }
    }
    return null;
  };
  const check = (layoutChanged = false) => {
    try {
      failure ??= inspect();
      if (layoutChanged && failure === null) preserveTargets();
    } catch {
      failure = false;
    }
    return failure;
  };
  const changed = () => { check(true); };
  const events = new AbortController();
  if (overlaps.length) {
    for (const name of ['scroll', 'resize', 'pointerover', 'pointerout', 'focusin', 'focusout', 'input']) {
      window.addEventListener(name, changed, { capture: true, signal: events.signal });
    }
  }
  let paintChecked = true;
  const checkBeforePaint = new ResizeObserver(() => {
    paintChecked = true;
    check();
  });
  const requirePaintCheck = () => {
    if (!paintChecked) failure ??= 'A frame was painted without a check';
  };
  let watchedFrames = 0;
  const watch = () => {
    watchedFrames += 1;
    checkBeforePaint.disconnect();
    requirePaintCheck();
    if (failure !== null) return;
    paintChecked = false;
    if (document.documentElement) checkBeforePaint.observe(document.documentElement);
    animation = requestAnimationFrame(watch);
  };
  const requireRunningWatch = () => {
    const before = watchedFrames;
    requestAnimationFrame(() => {
      if (watchedFrames === before) failure ??= 'A frame was painted without a check';
    });
  };
  const acceptsAttachShadow = /^(?:article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span|[^-]+-.*)$/;
  let removed: Set<Element> | undefined;
  const observer = new MutationObserver((changes) => {
    if (removed) {
      for (const change of changes) {
        for (const node of change.removedNodes) {
          if (!(node instanceof Element)) continue;
          removed.add(node);
          for (const child of Element.prototype.querySelectorAll.call(node, '*')) removed.add(child);
        }
      }
    }
    changed();
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  changed();
  let animation = requestAnimationFrame(watch);
  return (stop: boolean, capturing: boolean) => {
    requirePaintCheck();
    check();
    if (capturing) requireRunningWatch();
    const detached = removed;
    removed = capturing ? new Set() : undefined;
    if (stop) {
      cancelAnimationFrame(animation);
      checkBeforePaint.disconnect();
      observer.disconnect();
      events.abort();
      for (const layer of layers) layer.cancel();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
      for (const field of document.querySelectorAll(selector)) cancelFade(field);
    }
    if (stop || capturing || failure !== null) return failure;
    const elements = new Set([...document.querySelectorAll('*'), ...(detached ?? [])]);
    return Array.from(elements).filter(element => acceptsAttachShadow.test(element.localName));
  };
}

function withheld(reason: string): ConfigurationError {
  return new ConfigurationError('POLICY_DENIED', `Recording withheld because video field masking failed. ${reason}.`);
}

export function answered<T>(work: Promise<T>): Promise<T> {
  return withTimeout(work, 2_000, () => withheld('The page did not answer a mask check within 2 seconds'));
}

const listWithShadowRoots = { serialization: 'deep', maxDepth: 2, additionalParameters: { maxNodeDepth: 0, includeShadowTree: 'none' } } as const;

function checkShadowHosts(hosts: readonly unknown[]): void {
  for (const host of hosts as readonly { value?: { shadowRoot?: unknown } }[]) {
    if (host.value?.shadowRoot === null) continue;
    if (host.value?.shadowRoot === undefined) throw new Error('Could not inspect the masked controls.');
    throw withheld('The page contains a shadow tree');
  }
}

function invalidated(reason: string, failure?: Error): Error {
  if (!failure || isDisconnectedError(failure.cause) || isNavigationRaceError(failure.cause)) return withheld(reason);
  return failure;
}

export function maskStartupError(session: Session, cause: unknown): Error {
  const error = translateCdpError(cause, 'Video field masking');
  return session.isTargetDetached() ? invalidated('The active tab closed', error) : error;
}

export async function recordMaskedFields(
  session: Session,
  quality: number,
  fps: number,
  frame: (jpeg: Buffer) => Promise<void>,
  deferred: Set<() => Promise<void>>,
) {
  let failure: Error | undefined;
  const fail = (cause: unknown) => { failure ??= translateCdpError(cause, 'Video field masking'); };
  const invalidate = (reason: string) => { failure = invalidated(reason, failure); };
  let context: number | undefined;
  let retired = false;
  let objectId: string | undefined;
  const detach = [
    session.onDetach(() => { retired = true; }),
    session.on('Inspector.targetCrashed', () => {
      retired = true;
      objectId = undefined;
      fail(new EngineError('ENGINE_FAILURE', 'The page crashed during a masked recording.', { retryable: false }));
    }),
    session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
      if (executionContextId === context) retired = true;
    }),
    session.on('Runtime.executionContextsCleared', () => { if (context !== undefined) retired = true; }),
    session.on('Page.frameAttached', () => invalidate('An embedded frame was attached')),
    session.on('Page.frameNavigated', () => invalidate('The document changed')),
  ];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let stopping = false;
  const maskGroup = newObjectGroup();

  function releaseMask(): void {
    if (!stopping || objectId || !detach.length) return;
    for (const off of detach.splice(0)) off();
    void session.send('Runtime.releaseObjectGroup', { objectGroup: maskGroup }).catch(() => undefined);
  }

  async function check(id: string, phase: 'before' | 'after' | 'remove'): Promise<void> {
    const objectGroup = newObjectGroup();
    try {
      const { result, exceptionDetails } = await answered(session.send('Runtime.callFunctionOn', {
        objectId: id, objectGroup, functionDeclaration: 'function(stop, capturing) { return this(stop, capturing); }',
        arguments: [{ value: phase === 'remove' }, { value: phase === 'before' }],
        serializationOptions: listWithShadowRoots,
      }));
      if (exceptionDetails) throw new Error(phase === 'remove' ? 'Could not remove the video field mask.' : 'Could not check the video field mask.');
      const answer: unknown = result.deepSerializedValue?.value;
      if (phase === 'remove' && answer === false) return fail(new Error('Could not inspect the masked controls.'));
      if (typeof answer === 'string') {
        if (phase === 'remove') return fail(withheld(answer));
        throw withheld(answer);
      }
      if (Array.isArray(answer)) return checkShadowHosts(answer);
      if (phase === 'after' || result.subtype !== 'null') throw new Error('Could not inspect the masked controls.');
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  async function restore(): Promise<void> {
    if (!objectId) return releaseMask();
    const id = objectId;
    try {
      await check(id, 'remove');
    } catch (cause) {
      if (!retired) throw cause;
      fail(cause);
    }
    objectId = undefined;
    releaseMask();
  }

  async function removeMask(): Promise<void> {
    if (deferred.has(restore)) return;
    try {
      await restore();
    } catch (cause) {
      fail(cause);
      await restore().catch(() => { if (stopping) deferred.add(restore); });
    }
  }

  async function stop({ closed, discard }: { closed?: boolean; discard?: boolean }): Promise<Error | undefined> {
    stopping = true;
    clearTimeout(timer);
    await pending;
    if (!closed && !discard && !failure) await sample().catch(fail);
    await removeMask();
    if (closed || session.isTargetDetached()) invalidate('The active tab closed');
    releaseMask();
    return failure;
  }

  async function sample(): Promise<void> {
    const start = performance.now();
    if (failure) return;
    if (!objectId) throw new Error('Missing video field mask.');
    await check(objectId, 'before');
    const shot = await answered(session.send('Page.captureScreenshot', { format: 'jpeg', quality }));
    await check(objectId, 'after');
    if (failure) return;
    await withTimeout(frame(Buffer.from(shot.data, 'base64')), 2_000, () => new EngineError('OPERATION_TIMEOUT', 'Timed out encoding a masked video frame.', { retryable: false }));
    if (!stopping) {
      timer = setTimeout(() => {
        pending = sample().catch(fail).then(() => failure ? removeMask() : undefined);
      }, Math.max(0, 1000 / fps - (performance.now() - start)));
    }
  }

  try {
    const { frameTree } = await answered(session.send('Page.getFrameTree'));
    if (frameTree.childFrames?.length) throw withheld('The page contains an embedded frame');
    const { executionContextId } = await answered(session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: '__e2e_video_fields__' }));
    context = executionContextId;
    const { result, exceptionDetails } = await answered(session.send('Runtime.evaluate', {
      contextId: executionContextId, objectGroup: maskGroup,
      expression: `(${prepareFieldMask.toString()})(${installFieldMask.toString()})`,
    }));
    if (exceptionDetails || result.type !== 'function' || !result.objectId) throw new Error('Could not install video field masking.');
    objectId = result.objectId;
    await sample();
    if (failure) throw failure;
    return stop;
  } catch (cause) {
    const error = failure ?? translateCdpError(cause, 'Video field masking');
    await stop({ discard: true });
    throw error;
  }
}
