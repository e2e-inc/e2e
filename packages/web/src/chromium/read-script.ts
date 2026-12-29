import { CLOSED_SHADOW_ROOTS_KEY, encodeJsonTransfer, querySelectorAllDeep, queryXPath, REGISTRY_KEY } from '@e2e-dev/dom';

const LOCATE_WATCH_KEY = 'e2e.locateWatch';

function locateWatch(arm: boolean, token: number, closedKey: string, watchKey: string): boolean {
  interface Watch {
    readonly token: number;
    readonly roots: number;
    readonly observer: MutationObserver;
    changed: boolean;
  }
  const key = Symbol.for(watchKey);
  const closed = Reflect.get(globalThis, Symbol.for(closedKey)) as WeakMap<Element, ShadowRoot> | undefined;
  const roots: (Document | ShadowRoot)[] = [document];
  for (let at = 0; at < roots.length; at += 1) {
    for (const element of roots[at]!.querySelectorAll('*')) {
      const shadow = element.shadowRoot ?? closed?.get(element);
      if (shadow !== null && shadow !== undefined) roots.push(shadow);
    }
  }
  const current = Reflect.get(globalThis, key) as Watch | undefined;
  if (!arm) {
    if (current?.token !== token) return false;
    if (current.observer.takeRecords().length > 0) current.changed = true;
    return !current.changed && current.roots === roots.length;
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

export const PAGE_READ = `function (readSemantics, options, selectors, base64, enterFrames, textPatterns, collectValued, labelPatterns, narrow, narrowWithin, watch, scopeChains, keepWithin) {
  if (typeof watch === 'number') (${locateWatch.toString()})(true, watch, ${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)}, ${JSON.stringify(LOCATE_WATCH_KEY)});
  const encodeJsonTransfer = ${encodeJsonTransfer.toString()};
  const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
  const queryXPath = ${queryXPath.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const registryKey = ${JSON.stringify(REGISTRY_KEY)};
  const nodeProto = Object.getPrototypeOf(Element.prototype);
  const getNodeType = nodeProto ? Object.getOwnPropertyDescriptor(nodeProto, 'nodeType')?.get : undefined;
  const getNodeName = nodeProto ? Object.getOwnPropertyDescriptor(nodeProto, 'nodeName')?.get : undefined;
  const getOwnerDocument = nodeProto ? Object.getOwnPropertyDescriptor(nodeProto, 'ownerDocument')?.get : undefined;
  const getFirstChild = nodeProto ? Object.getOwnPropertyDescriptor(nodeProto, 'firstChild')?.get : undefined;
  const getNextSibling = nodeProto ? Object.getOwnPropertyDescriptor(nodeProto, 'nextSibling')?.get : undefined;
  const getLocalName = Object.getOwnPropertyDescriptor(Element.prototype, 'localName')?.get;
  const getNamespaceURI = Object.getOwnPropertyDescriptor(Element.prototype, 'namespaceURI')?.get;
  const getFirstElementChild = Object.getOwnPropertyDescriptor(Element.prototype, 'firstElementChild')?.get;
  const getNextElementSibling = Object.getOwnPropertyDescriptor(Element.prototype, 'nextElementSibling')?.get;
  const getShadowRoot = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const getInputValue = typeof HTMLInputElement === 'function' ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.get : undefined;
  const rawGetAttribute = Element.prototype.getAttribute;
  const getRootNodeFn = nodeProto ? Object.getOwnPropertyDescriptor(nodeProto, 'getRootNode')?.value : undefined;
  const nodeTypeOf = (node) => (getNodeType ? getNodeType.call(node) : node.nodeType);
  const nodeNameOf = (node) => (getNodeName ? getNodeName.call(node) : node.nodeName);
  const localNameOf = (el) => (getLocalName ? getLocalName.call(el) : el.localName);
  const namespaceOf = (el) => (getNamespaceURI ? getNamespaceURI.call(el) : el.namespaceURI);
  const ownerDocOf = (node) => (getOwnerDocument ? getOwnerDocument.call(node) : node.ownerDocument);
  const firstChildOf = (node) => (getFirstChild ? getFirstChild.call(node) : node.firstChild);
  const nextSiblingOf = (node) => (getNextSibling ? getNextSibling.call(node) : node.nextSibling);
  const firstElChild = (el) => (nodeTypeOf(el) === 1 && getFirstElementChild ? getFirstElementChild.call(el) : el.firstElementChild);
  const nextElSibling = (el) => (getNextElementSibling ? getNextElementSibling.call(el) : el.nextElementSibling);
  const openShadowOf = (el) => (getShadowRoot ? getShadowRoot.call(el) : el.shadowRoot);
  const getAttr = (el, attr) => rawGetAttribute.call(el, attr);
  const rootNodeOf = (node) => (typeof getRootNodeFn === 'function' ? getRootNodeFn.call(node) : node.getRootNode());
  const normalizeText = (text) => text.replace(/[\\u200b\\u00ad]/g, '').trim().replace(/\\s+/g, ' ');
  const skipForText = (element) => {
    const name = nodeNameOf(element);
    const head = ownerDocOf(element).head;
    return name === 'SCRIPT' || name === 'NOSCRIPT' || name === 'STYLE' || (head !== null && head.contains(element));
  };
  const domTexts = new Map();
  const domTextOf = (root) => {
    let full = domTexts.get(root);
    if (full !== undefined) return full;
    full = '';
    if (skipForText(root)) {
      domTexts.set(root, full);
      return full;
    }
    if (nodeNameOf(root) === 'INPUT' && (root.type === 'submit' || root.type === 'button' || root.type === 'reset')) {
      full = getInputValue ? getInputValue.call(root) : root.value;
    } else {
      for (let child = firstChildOf(root); child !== null; child = nextSiblingOf(child)) {
        if (nodeTypeOf(child) === 3) full += child.nodeValue || '';
        else if (nodeTypeOf(child) === 1) full += domTextOf(child);
      }
      const open = nodeTypeOf(root) === 1 ? openShadowOf(root) : null;
      if (open) full += domTextOf(open);
    }
    domTexts.set(root, full);
    return full;
  };
  const compilePageText = (pattern) => {
    if (pattern.kind === 'regexp') {
      const re = new RegExp(pattern.source, pattern.flags);
      return (full) => {
        re.lastIndex = 0;
        return re.test(full);
      };
    }
    if (pattern.exact) {
      const needle = normalizeText(pattern.value);
      return (full) => normalizeText(full) === needle;
    }
    const needle = normalizeText(pattern.value).toLowerCase();
    return (full) => normalizeText(full).toLowerCase().includes(needle);
  };
  const matched = Object.create(null);
  const invalid = Object.create(null);
  const keep = new Set();
  const narrowing = Array.isArray(narrow) && narrow.length > 0 && selectors.length === 1;
  let roots = document;
  if (narrowing && Array.isArray(narrowWithin)) {
    for (const scope of narrowWithin) {
      try {
        roots = querySelectorAllDeep(roots, scope, queryXPath);
      } catch (error) {
        invalid[scope] = error instanceof Error ? error.message : String(error);
        roots = [];
        break;
      }
    }
  }
  for (const selector of selectors) {
    try {
      let found = querySelectorAllDeep(roots, selector, queryXPath);
      if (narrowing) {
        for (const step of narrow) {
          if (step.kind === 'text') {
            const test = compilePageText(step.pattern);
            found = found.filter((el) => step.negate ? !test(domTextOf(el)) : test(domTextOf(el)));
          } else {
            const pos = step.index === 'first' ? 0 : step.index === 'last' ? found.length - 1 : step.index;
            const picked = found[pos];
            found = picked === undefined ? [] : [picked];
          }
        }
      }
      matched[selector] = found;
      for (const element of found) keep.add(element);
    } catch (error) {
      invalid[selector] = error instanceof Error ? error.message : String(error);
    }
  }
  for (const chain of Array.isArray(scopeChains) ? scopeChains : []) {
    let found = document;
    try {
      for (const selector of chain) found = querySelectorAllDeep(found, selector, queryXPath);
    } catch {
      continue;
    }
    for (const element of found) keep.add(element);
  }
  const kept = globalThis[Symbol.for(registryKey)];
  for (const { scopes, selector } of Array.isArray(keepWithin) ? keepWithin : []) {
    const roots = [];
    for (const id of scopes) {
      const element = kept?.get(id)?.deref();
      if (element !== undefined && element.isConnected) roots.push(element);
    }
    if (roots.length === 0) continue;
    try {
      for (const element of querySelectorAllDeep(roots, selector, queryXPath)) keep.add(element);
    } catch {
      continue;
    }
  }
  if (document.documentElement === null) {
    return encodeJsonTransfer({ nodes: [], ids: [], truncated: false, href: location.href, title: '', viewport: { width: innerWidth, height: innerHeight }, scroll: { x: scrollX, y: scrollY }, selected: {}, invalid }, base64);
  }
  // Where a locator counts each listed element inside a shadow root, as selectors walk them: a root's own
  // elements first, then each shadow root its elements host, in their order, the same way. A closed root, which
  // selectors never enter, comes after all of those, in the order the read meets them. Only a locator read pays for it.
  const closedRoots = globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})];
  const textTests = textPatterns.map(compilePageText);
  const textHits = textPatterns.map(() => []);
  if (textPatterns.some((pattern) => pattern.innermost)) {
    for (let index = 0; index < textPatterns.length; index += 1) {
      if (!textPatterns[index].innermost) continue;
      const test = textTests[index];
      const results = textHits[index];
      const walkText = (root) => {
        let anyChild = false;
        for (let child = firstElChild(root); child !== null; child = nextElSibling(child)) {
          if (walkText(child)) anyChild = true;
        }
        const open = openShadowOf(root);
        if (open) {
          for (let child = open.firstElementChild; child !== null; child = nextElSibling(child)) {
            walkText(child);
          }
        }
        const closed = closedRoots?.get(root);
        if (closed) {
          for (let child = closed.firstElementChild; child !== null; child = nextElSibling(child)) {
            walkText(child);
          }
        }
        const matches = test(domTextOf(root));
        const shadowMatches = Boolean(open) && test(domTextOf(open));
        if (matches && !anyChild && !shadowMatches && !skipForText(root)) {
          results.push(root);
          if (!enterFrames && options.mode.filter !== undefined) keep.add(root);
        }
        return matches;
      };
      walkText(document.documentElement);
    }
  }
  const read = readSemantics(document.documentElement, { ...options, registry: registryKey, keep });
  const listed = new Set(read.ids);
  const selected = Object.create(null);
  const listedIds = (elements) => elements.map((element) => element[REF_KEY]).filter((id) => listed.has(id));
  for (const selector in matched) selected[selector] = listedIds(matched[selector]);
  const registry = globalThis[Symbol.for(registryKey)];
  let textMatches;
  if (textPatterns.length > 0) {
    textMatches = textHits.map(listedIds);
    if (textPatterns.some((pattern) => !pattern.innermost)) {
      for (const id of read.ids) {
        const element = registry?.get(id)?.deref();
        if (element === undefined || element[REF_KEY] !== id) continue;
        const full = domTextOf(element);
        for (let index = 0; index < textTests.length; index += 1) {
          if (!textPatterns[index].innermost && textTests[index](full)) textMatches[index].push(id);
        }
      }
    }
  }
  let labelMatches;
  if (Array.isArray(labelPatterns) && labelPatterns.length > 0) {
    // Each tree's controls with their labels, read once from the labels' built-in \`control\` getter: reading \`labels\`
    // element by element walks the whole document for each one, and the browser gives only a labelable control a label.
    const labelsByRoot = new Map();
    const controlOf = Object.getOwnPropertyDescriptor(HTMLLabelElement.prototype, 'control')?.get;
    const labelsOf = (element) => {
      const root = rootNodeOf(element);
      let byControl = labelsByRoot.get(root);
      if (byControl === undefined) {
        byControl = new Map();
        labelsByRoot.set(root, byControl);
        if (controlOf !== undefined && typeof root.querySelectorAll === 'function') {
          for (const label of root.querySelectorAll('label')) {
            if (label.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
            const control = controlOf.call(label);
            if (control === null) continue;
            const labels = byControl.get(control);
            if (labels === undefined) byControl.set(control, [label]);
            else labels.push(label);
          }
        }
      }
      return byControl.get(element) ?? [];
    };
    const getAriaLabelledByElements = Object.getOwnPropertyDescriptor(Element.prototype, 'ariaLabelledByElements')?.get;
    const primaryLabelsOf = (element) => {
      const labelledByElements = getAriaLabelledByElements?.call(element);
      if (labelledByElements && labelledByElements.length > 0) {
        return Array.from(labelledByElements, (target) => domTextOf(target));
      }
      const labelledBy = getAttr(element, 'aria-labelledby');
      if (labelledBy !== null && labelledBy.trim() !== '') {
        const root = rootNodeOf(element);
        const byId = typeof root.getElementById === 'function' ? root : ownerDocOf(element);
        const parts = [];
        for (const token of labelledBy.trim().split(/\\s+/)) {
          const target = byId.getElementById(token);
          if (target !== null) parts.push(domTextOf(target));
        }
        if (parts.length > 0) return parts;
      }
      const ariaLabel = getAttr(element, 'aria-label');
      if (ariaLabel !== null && ariaLabel.trim() !== '') return [ariaLabel];
      return labelsOf(element).map((label) => domTextOf(label));
    };
    const labelTests = labelPatterns.map(compilePageText);
    labelMatches = labelPatterns.map(() => []);
    for (const id of read.ids) {
      const element = registry?.get(id)?.deref();
      if (element === undefined) continue;
      const values = primaryLabelsOf(element);
      if (values.length === 0) continue;
      for (let index = 0; index < labelTests.length; index += 1) {
        if (values.some(labelTests[index])) labelMatches[index].push(id);
      }
    }
  }
  let valued;
  if (collectValued === true) {
    valued = [];
    for (const id of read.ids) {
      const element = registry?.get(id)?.deref();
      const control = element?.namespaceURI === 'http://www.w3.org/1999/xhtml' ? element.localName : '';
      if (control === 'input' ? element.type !== 'checkbox' && element.type !== 'radio' : control === 'textarea' || control === 'select') valued.push(id);
    }
  }
  const order = Object.create(null);
  if (options.mode.kind === 'all') {
    const rootOf = new Map();
    const hosted = new Map();
    const adopt = (root) => {
      const above = rootNodeOf(root.host);
      const beside = hosted.get(above);
      if (beside !== undefined) {
        if (!beside.includes(root)) beside.push(root);
        return;
      }
      hosted.set(above, [root]);
      if (above.nodeType === 11 && above.host != null) adopt(above);
    };
    for (const id of read.ids) {
      const element = registry?.get(id)?.deref();
      if (element === undefined) continue;
      const root = rootNodeOf(element);
      if (root.nodeType !== 11 || root.host == null) continue;
      rootOf.set(id, root);
      adopt(root);
    }
    if (rootOf.size !== 0) {
      const isClosed = (root) => root.mode === 'closed' || closedRoots?.get(root.host) === root;
      const sortRoots = (above) => {
        const roots = hosted.get(above);
        if (roots === undefined) return [];
        return roots.slice().sort((a, b) => (a.host.compareDocumentPosition(b.host) & 4 ? -1 : 1));
      };
      const closedList = [];
      const collectClosed = (above) => {
        for (const root of sortRoots(above)) {
          if (isClosed(root)) closedList.push(root);
          collectClosed(root);
        }
      };
      collectClosed(document);
      const ranks = new Map();
      const rankOpen = (above) => {
        for (const root of sortRoots(above)) {
          if (isClosed(root)) continue;
          ranks.set(root, ranks.size + 1);
          rankOpen(root);
        }
      };
      rankOpen(document);
      for (const closed of closedList) {
        ranks.set(closed, ranks.size + 1);
        rankOpen(closed);
      }
      for (const id of read.ids) {
        const root = rootOf.get(id);
        if (root === undefined) continue;
        const rank = ranks.get(root);
        if (rank !== undefined) order[id] = rank;
      }
    }
  }
  const data = {
    nodes: read.nodes,
    ids: read.ids,
    truncated: read.truncated,
    href: location.href,
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight },
    scroll: { x: scrollX, y: scrollY },
    selected,
    invalid,
    order,
    ...(textMatches === undefined ? {} : { textMatches }),
    ...(labelMatches === undefined ? {} : { labelMatches }),
    ...(valued === undefined ? {} : { valued }),
  };
  const sent = encodeJsonTransfer(data, base64);
  if (!enterFrames) return sent;
  const frames = [];
  for (let index = 0; index < read.nodes.length; index += 1) {
    const at = read.nodes[index].frame;
    if (at !== undefined) frames[at] = registry?.get(read.ids[index])?.deref() ?? null;
  }
  return frames.length === 0 ? sent : [sent, ...frames];
}`;
