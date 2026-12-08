import { describe, expect, it } from 'vitest';
import { labelPrecedenceFunction } from '../../src/in-page/label-precedence.ts';

// The page function runs in a browser; this fake DOM gives it elements with attributes, text, labels, and an id lookup.

class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  shadowRoot: FakeNode | null = null;
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly nodeValue: string | null = null,
  ) {}
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  contains(node: FakeNode): boolean {
    for (let at: FakeNode | null = node; at !== null; at = at.parentNode) if (at === this) return true;
    return false;
  }
  append(...children: FakeNode[]): this {
    for (const child of children) {
      child.parentNode = this;
      this.childNodes.push(child);
    }
    return this;
  }
}

class FakeDocument extends FakeNode {
  readonly head = new FakeElement('HEAD', this);
  constructor() {
    super(9, '#document');
  }
  getElementById(id: string): FakeElement | null {
    const walk = (node: FakeNode): FakeElement | null => {
      if (node instanceof FakeElement && node.attributes.id === id) return node;
      for (const child of node.childNodes) {
        const found = walk(child);
        if (found !== null) return found;
      }
      return null;
    };
    return walk(this);
  }
}

class FakeElement extends FakeNode {
  readonly attributes: Record<string, string> = {};
  labels: FakeElement[] | null = null;
  type = 'text';
  value = '';
  constructor(
    tag: string,
    readonly ownerDocument: FakeDocument,
  ) {
    super(1, tag);
  }
  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }
  getRootNode(): FakeNode {
    const parent = this.parentNode;
    return parent === null ? this : parent instanceof FakeElement ? parent.getRootNode() : parent;
  }
}

/** The labels the page function reads for `el`. */
function labelsOf(el: FakeElement): string[] {
  return labelPrecedenceFunction([el as unknown as Element])[0]!;
}

describe('labelPrecedenceFunction', () => {
  const document = new FakeDocument();
  const element = (tag: string, attributes: Record<string, string> = {}, ...text: string[]): FakeElement => {
    const el = new FakeElement(tag, document);
    Object.assign(el.attributes, attributes);
    el.append(...text.map((each) => new FakeNode(3, '#text', each)));
    return el;
  };
  const target = element('SPAN', { id: 'new' }, 'New ', 'Label');
  const native = element('LABEL', {}, 'Native Label');
  document.append(element('BODY').append(target, native));

  it('reads the aria-labelledby targets first, then a non-blank aria-label, then a control\'s <label> elements', () => {
    const input = element('INPUT', { 'aria-labelledby': 'missing new', 'aria-label': 'Old Label' });
    input.labels = [native];
    document.childNodes[0]!.append(input);
    expect(labelsOf(input)).toEqual(['New Label']);
    delete input.attributes['aria-labelledby'];
    expect(labelsOf(input)).toEqual(['Old Label']);
    input.attributes['aria-label'] = '  ';
    expect(labelsOf(input)).toEqual(['Native Label']);
  });

  it('reads no <label> of an element that is not a labelable control', () => {
    const hidden = element('INPUT');
    hidden.type = 'hidden';
    hidden.labels = [native];
    const div = element('DIV');
    div.labels = [native];
    expect(labelsOf(hidden)).toEqual([]);
    expect(labelsOf(div)).toEqual([]);
  });

  it('reads a target\'s text as Playwright does: descendants and an open shadow root, no script, a button input\'s value', () => {
    const shadow = new FakeNode(11, '#document-fragment').append(new FakeNode(3, '#text', ' shadow'));
    const host = element('SPAN', { id: 'host' }, 'Light');
    host.shadowRoot = shadow;
    const button = element('INPUT');
    button.type = 'submit';
    button.value = 'Send';
    const wrapper = element('DIV', { id: 'wrapper' }, 'A ');
    wrapper.append(element('SCRIPT', {}, 'ignored'), host, button);
    const field = element('TEXTAREA', { 'aria-labelledby': 'wrapper' });
    document.childNodes[0]!.append(wrapper, field);
    expect(labelsOf(field)).toEqual(['A Light shadowSend']);
  });
});
