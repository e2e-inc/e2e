/**
 * The labels Playwright's `getByLabel` searches for a regular expression or
 * a substring (its `getElementLabels`), for the elements of one read: an
 * element's `aria-labelledby` targets when it has any, else its
 * `aria-label` when it is not blank, else the `<label>` elements of a
 * labelable control. So a field labelled by another element is not found
 * by its `aria-label` or its `<label>`. An exact string matches every one of
 * those sources (`RawNodeData.labels`), as `@e2e-dev/web`'s does. A target or
 * a `<label>` reads as its text as Playwright's text engines read it: its
 * text nodes and its descendants', an open shadow root's after, nothing of
 * a script or style.
 *
 * The page library sends it as source text (`page-lib.ts`), so it is one
 * self-contained function: no imports beyond types, no module-scope
 * references. It answers one list per element; an element that is gone has
 * none.
 */
export const labelPrecedenceFunction = (elements: readonly (Element | undefined)[]): string[][] => {
  const LABELABLE = ['BUTTON', 'METER', 'OUTPUT', 'PROGRESS', 'SELECT', 'TEXTAREA'];
  const textOf = (node: Element | ShadowRoot): string => {
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.nodeName === 'SCRIPT' || el.nodeName === 'NOSCRIPT' || el.nodeName === 'STYLE' || (el.ownerDocument.head !== null && el.ownerDocument.head.contains(el))) return '';
      const input = el as HTMLInputElement;
      if (el.nodeName === 'INPUT' && (input.type === 'submit' || input.type === 'button' || input.type === 'reset')) return input.value;
    }
    let text = '';
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === 3) text += child.nodeValue ?? '';
      else if (child.nodeType === 1) text += textOf(child as Element);
    }
    if (node.nodeType === 1 && (node as Element).shadowRoot !== null) text += textOf((node as Element).shadowRoot!);
    return text;
  };
  /** The elements `aria-labelledby` names: the reflected list, else each id looked up in the element's own tree. */
  const labelledBy = (el: Element): Element[] => {
    const reflected = (el as Element & { ariaLabelledByElements?: readonly Element[] | null }).ariaLabelledByElements;
    if (reflected !== undefined && reflected !== null) return Array.from(reflected);
    const root = el.getRootNode() as Document | ShadowRoot;
    if (root.nodeType !== 9 && root.nodeType !== 11) return [];
    const found: Element[] = [];
    for (const id of (el.getAttribute('aria-labelledby') ?? '').split(/[ \t\n\f\r]+/)) {
      const target = id === '' ? null : root.getElementById(id);
      if (target !== null && found.indexOf(target) === -1) found.push(target);
    }
    return found;
  };
  return elements.map((el) => {
    if (el === undefined) return [];
    const targets = labelledBy(el);
    if (targets.length > 0) return targets.map(textOf);
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel !== null && ariaLabel.trim() !== '') return [ariaLabel];
    if (LABELABLE.indexOf(el.nodeName) === -1 && !(el.nodeName === 'INPUT' && (el as HTMLInputElement).type !== 'hidden')) return [];
    return Array.from((el as HTMLInputElement).labels ?? [], textOf);
  });
};
