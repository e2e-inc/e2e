import { CLOSED_SHADOW_ROOTS_KEY } from '@e2e-dev/dom';

export const LOCATE_WATCH_KEY = 'e2e.locateWatch';

export function locateWatch(arm: boolean, token: number, closedKey: string, watchKey: string): boolean {
  interface Watch {
    readonly token: number;
    readonly roots: number;
    readonly observer: MutationObserver;
    changed: boolean;
  }
  const key = Symbol.for(watchKey);
  const current = Reflect.get(globalThis, key) as Watch | undefined;
  if (!arm) {
    if (current?.token !== token) return false;
    if (current.observer.takeRecords().length > 0) current.changed = true;
    if (current.changed) return false;
  }
  const closed = Reflect.get(globalThis, Symbol.for(closedKey)) as (WeakMap<Element, ShadowRoot> & { anyCount?: number; scannedDocs?: WeakSet<Document> }) | undefined;
  const collectRoots = (): (Document | ShadowRoot)[] => {
    const list: (Document | ShadowRoot)[] = [document];
    const tracked = closed !== undefined && typeof closed.anyCount === 'number' && closed.scannedDocs instanceof WeakSet;
    if (tracked && closed.anyCount === 0 && closed.scannedDocs!.has(document)) {
      if ((document.defaultView?.frames.length ?? 0) === 0) return list;
      closed.anyCount = 1;
    }
    let mayAcquireShadow = false;
    const checkTemplate = (fragment: DocumentFragment): boolean => {
      for (const el of fragment.querySelectorAll('*')) {
        if ((el.shadowRoot ?? closed?.get(el)) != null) return true;
        if (el.localName === 'template' && 'content' in el && checkTemplate((el as HTMLTemplateElement).content)) return true;
      }
      return false;
    };
    for (let at = 0; at < list.length; at += 1) {
      const root = list[at]!;
      const elements = 'getElementsByTagName' in root && typeof root.getElementsByTagName === 'function'
        ? root.getElementsByTagName('*')
        : root.querySelectorAll('*');
      for (let i = 0; i < elements.length; i += 1) {
        const element = elements[i]!;
        const shadow = element.shadowRoot ?? closed?.get(element);
        if (shadow !== null && shadow !== undefined) list.push(shadow);
        if (at === 0 && !mayAcquireShadow) {
          const tag = element.localName;
          if (tag === 'iframe' || tag === 'frame') mayAcquireShadow = true;
          else if (tag === 'template' && 'content' in element && checkTemplate((element as HTMLTemplateElement).content)) mayAcquireShadow = true;
        }
      }
    }
    if (tracked) {
      if (list.length > 1 || mayAcquireShadow) closed.anyCount = Math.max(closed.anyCount!, Math.max(1, list.length - 1));
      else if (document.readyState !== 'loading') closed.scannedDocs!.add(document);
    }
    return list;
  };
  const roots = collectRoots();
  if (!arm) {
    return current!.roots === roots.length;
  }
  current?.observer.disconnect();
  const watch: Watch = {
    token,
    roots: roots.length,
    changed: false,
    observer: new MutationObserver(() => {
      watch.changed = true;
      watch.observer.disconnect();
    }),
  };
  for (const root of roots) watch.observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  Reflect.set(globalThis, key, watch);
  return true;
}

export const LOCATE_UNCHANGED = `function (token) {
  return (${locateWatch.toString()})(false, token, ${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)}, ${JSON.stringify(LOCATE_WATCH_KEY)});
}`;
