/**
 * What a role query reads beyond the semantic tree, as Playwright's role
 * selector reads it (`getByRole` on `@e2e-dev/web`), for the elements of one
 * read. The page library sends it as source text (`page-lib.ts`), so it is
 * one self-contained function: no imports beyond types, no module-scope
 * references.
 *
 * - `hidden`: Playwright's `isElementHiddenForAria`. Unlike the tree's
 *   `hidden` state, which is render visibility, it never reads a box: an
 *   empty element with no size and an `<option>` of a closed `<select>` are
 *   in the accessibility tree. An option inside a `<select>` ignores its own
 *   `visibility`; `display: none`, `aria-hidden="true"`, and an element in a
 *   shadow host's light tree that no slot takes hide an element with
 *   everything under it.
 * - `mixedChecked` and `mixedPressed`: elements whose checked or pressed
 *   state is `mixed` (an indeterminate input, `aria-checked="mixed"`,
 *   `aria-pressed="mixed"`), which a query for `true` or for `false` both
 *   leave out.
 *
 * Each list holds indices into `elements`. An element that is gone, or has
 * no role, is in none of them.
 */
export const roleStatesFunction = (
  elements: readonly (Element | undefined)[],
  roles: readonly (string | null | undefined)[],
): { hidden: number[]; mixedChecked: number[]; mixedPressed: number[] } => {
  const CHECKED_ROLES = ['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem'];
  const styles = new Map<Element, CSSStyleDeclaration | undefined>();
  const styleOf = (el: Element): CSSStyleDeclaration | undefined => {
    if (!styles.has(el)) styles.set(el, el.ownerDocument.defaultView?.getComputedStyle(el));
    return styles.get(el);
  };
  const parentOf = (el: Element): Element | null => {
    if (el.parentElement !== null) return el.parentElement;
    const parent = el.parentNode;
    return parent !== null && parent.nodeType === 11 ? (parent as ShadowRoot).host : null;
  };
  const isVisibleText = (node: Node): boolean => {
    const range = node.ownerDocument!.createRange();
    range.selectNode(node);
    const rect = range.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const outOfTree = new Map<Element, boolean>();
  /** `display: none`, `aria-hidden="true"`, or unslotted light content on the element or any ancestor across shadow hosts. */
  const belongsToHidden = (el: Element): boolean => {
    const known = outOfTree.get(el);
    if (known !== undefined) return known;
    let hidden = el.parentElement !== null && el.parentElement.shadowRoot !== null && el.assignedSlot === null;
    if (!hidden) {
      const style = styleOf(el);
      hidden = style === undefined || style.display === 'none' || (el.getAttribute('aria-hidden') ?? '').toLowerCase() === 'true';
    }
    if (!hidden) {
      const parent = parentOf(el);
      if (parent !== null) hidden = belongsToHidden(parent);
    }
    outOfTree.set(el, hidden);
    return hidden;
  };
  const hiddenForAria = (el: Element): boolean => {
    const tag = el.tagName.toUpperCase();
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return true;
    const style = styleOf(el);
    const isSlot = el.nodeName === 'SLOT';
    if (style?.display === 'contents' && !isSlot) {
      if (belongsToHidden(el)) return true;
      for (let child = el.firstChild; child !== null; child = child.nextSibling) {
        if (child.nodeType === 1 && !hiddenForAria(child as Element)) return false;
        if (child.nodeType === 3 && isVisibleText(child)) return false;
      }
      return true;
    }
    const optionInSelect = el.nodeName === 'OPTION' && el.closest('select') !== null;
    if (!optionInSelect && !isSlot && style !== undefined) {
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return true;
      if (style.visibility !== 'visible') return true;
    }
    return belongsToHidden(el);
  };
  const hidden: number[] = [];
  const mixedChecked: number[] = [];
  const mixedPressed: number[] = [];
  for (let index = 0; index < elements.length; index += 1) {
    const el = elements[index];
    const role = roles[index];
    if (el === undefined || typeof role !== 'string' || role === '') continue;
    if (hiddenForAria(el)) hidden.push(index);
    const input = el.nodeName === 'INPUT' ? (el as HTMLInputElement) : undefined;
    const native = input !== undefined && (input.type === 'checkbox' || input.type === 'radio');
    if (native && input.indeterminate === true) mixedChecked.push(index);
    else if (!native && CHECKED_ROLES.indexOf(role) !== -1 && (el.getAttribute('aria-checked') ?? '').toLowerCase() === 'mixed') mixedChecked.push(index);
    if (role === 'button' && (el.getAttribute('aria-pressed') ?? '').toLowerCase() === 'mixed') mixedPressed.push(index);
  }
  return { hidden, mixedChecked, mixedPressed };
};
