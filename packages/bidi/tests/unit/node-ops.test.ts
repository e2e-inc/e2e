import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeUnder, nodeOp } from '../../src/in-page/node-ops.ts';

// The page functions run in a browser; these tests give them the few DOM classes and members each case reaches.

class FakeDocument {
  activeElement: FakeElement | null = null;
  /** The node whose contents each range the selection holds covers. */
  selected: unknown[] = [];
  createElement(tag: string): FakeElement {
    return tag === 'input' ? new FakeInput(this) : new FakeHTMLElement(tag, this);
  }
  createRange(): { contents: unknown; selectNodeContents(node: unknown): void } {
    return {
      contents: undefined,
      selectNodeContents(node: unknown) {
        this.contents = node;
      },
    };
  }
  getSelection(): { removeAllRanges(): void; addRange(range: { contents: unknown }): void } {
    return {
      removeAllRanges: () => {
        this.selected = [];
      },
      addRange: (range) => {
        this.selected.push(range.contents);
      },
    };
  }
}

class FakeShadowRoot {
  activeElement: FakeElement | null = null;
}

class FakeElement {
  parentElement: FakeElement | null = null;
  isConnected = true;
  shadowRoot: FakeShadowRoot | null = null;
  readonly attributes = new Map<string, string>();
  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  getRootNode(): FakeDocument {
    return this.ownerDocument;
  }
  dispatchEvent(): boolean {
    return true;
  }
}

class FakeHTMLElement extends FakeElement {
  isContentEditable = false;
  /** Whether `focus()` gives the element focus: a span takes none. */
  focusable = true;
  /** The app's focus handler. */
  onFocus: (() => void) | undefined;
  focus(): void {
    if (this.focusable) this.ownerDocument.activeElement = this;
    this.onFocus?.();
  }
}

class FakeInput extends FakeHTMLElement {
  type = 'text';
  value = '';
  checked = false;
  constructor(owner: FakeDocument) {
    super('INPUT', owner);
  }
}

class FakeOption {
  constructor(
    readonly label: string,
    readonly value = label,
  ) {}
  get text(): string {
    return this.label;
  }
  hasAttribute(): boolean {
    return false;
  }
  matches(): boolean {
    return false;
  }
}

class FakeSelect extends FakeHTMLElement {
  options: FakeOption[] = [];
  selectedIndex = -1;
  constructor(owner: FakeDocument) {
    super('SELECT', owner);
  }
}

class FakeTextArea extends FakeHTMLElement {}
class FakeSVGElement extends FakeElement {}

/** A fake handed to the page function as the DOM node it stands for. */
function asNode(fake: FakeElement): Node {
  return fake as unknown as Node;
}

let doc: FakeDocument;

beforeEach(() => {
  doc = new FakeDocument();
  vi.stubGlobal('Document', FakeDocument);
  vi.stubGlobal('ShadowRoot', FakeShadowRoot);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeHTMLElement);
  vi.stubGlobal('HTMLInputElement', FakeInput);
  vi.stubGlobal('HTMLSelectElement', FakeSelect);
  vi.stubGlobal('HTMLTextAreaElement', FakeTextArea);
  vi.stubGlobal('SVGElement', FakeSVGElement);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('nodeOp', () => {
  it('reads aria-checked on the first token of a role list, in any case', () => {
    const toggle = new FakeHTMLElement('DIV', doc);
    toggle.attributes.set('role', ' Switch checkbox');
    toggle.attributes.set('aria-checked', 'TRUE');
    expect(nodeOp(asNode(toggle), 'readChecked', [])).toBe(true);
  });

  it('selects the option there after a focus handler reordered them', () => {
    const select = new FakeSelect(doc);
    select.options = [new FakeOption('A'), new FakeOption('B')];
    select.onFocus = () => {
      select.options = [new FakeOption('B'), new FakeOption('A')];
    };
    expect(nodeOp(asNode(select), 'selectOption', [{ label: 'B' }])).toEqual({ ok: true });
    expect(select.selectedIndex).toBe(0);
  });

  it('selects nothing in a select its focus handler replaced', () => {
    const select = new FakeSelect(doc);
    select.options = [new FakeOption('A')];
    select.onFocus = () => {
      select.isConnected = false;
    };
    expect(() => nodeOp(asNode(select), 'selectOption', [{ label: 'A' }])).toThrow(/detached/);
    expect(select.selectedIndex).toBe(-1);
  });

  it('sets no value on an input its focus handler replaced', () => {
    const input = new FakeInput(doc);
    input.type = 'date';
    input.onFocus = () => {
      input.isConnected = false;
    };
    expect(() => nodeOp(asNode(input), 'setValue', ['2024-01-02'])).toThrow(/detached/);
    expect(input.value).toBe('');
  });

  it('focuses the editing host for an element inside it, and selects the element there', () => {
    const host = new FakeHTMLElement('DIV', doc);
    host.isContentEditable = true;
    const span = new FakeHTMLElement('SPAN', doc);
    span.isContentEditable = true;
    span.focusable = false;
    span.parentElement = host;
    doc.selected = [host];
    expect(nodeOp(asNode(span), 'selectContents', [])).toBe(true);
    expect(doc.activeElement).toBe(host);
    expect(doc.selected).toEqual([span]);
  });
});

describe('activeUnder', () => {
  it('follows focus into a closed shadow root the preload recorded', () => {
    const host = new FakeHTMLElement('X-FIELD', doc);
    const inner = new FakeInput(doc);
    const root = new FakeShadowRoot();
    root.activeElement = inner;
    doc.activeElement = host;
    const closed = new WeakMap<FakeElement, FakeShadowRoot>([[host, root]]);
    expect(activeUnder(doc as unknown as Node, closed as unknown as WeakMap<Element, ShadowRoot>)).toBe(inner);
  });
});
