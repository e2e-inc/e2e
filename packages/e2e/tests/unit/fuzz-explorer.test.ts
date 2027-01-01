import { assert, describe, expect, it } from 'vitest';
import { prepareObservation } from '@e2e-dev/core/lib/agent/observation';
import { relocateDescriptor } from '@e2e-dev/core/lib/cache/relocate';
import type { GrammarVerb, SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { Explorer } from '../../src/fuzz/explorer.ts';

const verbs = new Set<GrammarVerb>(['tap', 'type', 'select', 'scroll', 'back', 'navigate']);

function node(id: string, role: string, name: string, fields: Partial<SemanticNode> = {}): SemanticNode {
  return { ref: { id, revision: 'r' }, role, name, ...fields };
}

function shop(children: readonly SemanticNode[]) {
  const tree = node('root', 'document', 'Shop', { children });
  const seen = prepareObservation({
    kind: 'semantic', tree, root: tree.ref, revision: 'r', truncated: false, location: 'https://store.test/shop',
    capturedAt: '2026-01-01T00:00:00.000Z', viewport: { width: 800, height: 600 },
  }, { maxBytes: 65_536, redact: (text) => text });
  assert(seen.kind === 'semantic');
  return seen;
}

describe('web fuzz exploration', () => {
  it('repeats seeded choices and generated inputs across fresh node ids and tries every edge before repeating', () => {
    const sequence = (seed: string, prefix: string) => {
      const explorer = new Explorer({
        inputs: {
          Quantity: (fc) => fc.integer({ min: -1, max: 999 }),
          email: (fc) => fc.emailAddress(),
          promo: (fc) => fc.constantFrom('SAVE10', 'INVALID'),
        },
      }, seed);
      return Array.from({ length: 6 }, (_, index) => {
        const page = shop([
          node(`${prefix}-${index}-1`, 'spinbutton', 'Quantity', { attributes: { type: 'number' }, value: '1' }),
          node(`${prefix}-${index}-2`, 'textbox', 'Your email', { attributes: { type: 'email' }, value: '' }),
          node(`${prefix}-${index}-3`, 'textbox', 'Discount code', { testId: 'promo', value: '' }),
        ]);
        const { action } = explorer.choose(explorer.candidates(page, verbs, false));
        assert(action.kind === 'fill');
        return [action.target.name, action.value];
      });
    };
    const first = sequence('checkout', 'a');
    expect(first).toEqual(sequence('checkout', 'b'));
    expect(first).not.toEqual(sequence('cart', 'a'));
    expect(first.slice(0, 3)).toEqual([
      ['Your email', 'fuzz-737921@example.test'],
      ['Discount code', 'SAVE10'],
      ['Quantity', '646'],
    ]);
  });

  it('only offers allowed links, enabled controls and selectable options, including on repeated observations', () => {
    const explorer = new Explorer({
      allow: [{ url: /^\/(?:cart|shop)$/g }],
      avoid: [{ name: 'Shop' }, { role: 'button', name: /disconnect/gi }, { testId: 'submit' }, { role: 'option', name: 'Rush' }],
    }, '42');
    const page = shop([
      node('1', 'link', 'Cart', { attributes: { href: 'https://store.test/cart' } }),
      node('2', 'link', 'Sort', { attributes: { href: 'https://store.test/shop?…' } }),
      node('3', 'link', 'Help', { attributes: { href: 'https://support.test/shop' }, children: [node('help', 'button', 'Visit help')] }),
      node('4', 'link', 'Exit', { attributes: { href: 'https://store.test/exit?…' } }),
      node('5', 'button', 'Disconnect account'),
      node('6', 'button', 'Submit', { testId: 'submit' }),
      node('7', 'button', 'Delete account'),
      node('8', 'button', 'Upload', { attributes: { type: 'file' } }),
      node('9', 'textbox', 'Password', { states: { secure: true } }),
      node('10', 'textbox', 'Account', { states: { readonly: true }, value: 'Tom' }),
      node('11', 'combobox', 'Delivery', { value: 'Standard', children: [
        node('12', 'option', 'Standard', { states: { selected: true } }),
        node('13', 'option', 'Express', { states: { disabled: true } }),
        node('14', 'option', 'Rush'),
        node('15', 'option', 'Pickup'),
      ] }),
      node('16', 'button', 'Details', { rect: { x: 0, y: 680, width: 60, height: 23 } }),
      node('17', 'button', 'Submit changes', { framePath: ['iframe#admin'] }),
      node('18', 'combobox', 'Color', { states: { expanded: true } }),
      node('19', 'listbox', 'Colors', { children: [
        node('20', 'option', 'Red', { states: { selected: true } }),
        node('21', 'option', 'Blue'),
      ] }),
      node('22', 'combobox', 'City', { value: '' }),
    ]);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(explorer.candidates(page, verbs, true).map(({ action }) => action)).toEqual([
        { kind: 'navigate', url: 'https://store.test/cart' },
        { kind: 'tap', target: { role: 'link', name: 'Cart' } },
        { kind: 'tap', target: { role: 'link', name: 'Sort' } },
        { kind: 'select', target: { role: 'combobox', name: 'Delivery' }, value: 'Pickup' },
        { kind: 'tap', target: { role: 'button', name: 'Details' } },
        { kind: 'tap', target: { role: 'combobox', name: 'Color' } },
        { kind: 'tap', target: { role: 'option', name: 'Blue' } },
        { kind: 'fill', target: { role: 'combobox', name: 'City' }, value: '' },
        { kind: 'scroll', direction: 'down' },
        { kind: 'back' },
      ]);
    }
  });

  it('counts guided choices and relocates duplicate controls without relying on live ids', () => {
    const explorer = new Explorer({}, '42');
    const controls = (prefix: string) => shop([node(prefix + '1', 'button', 'Add'), node(prefix + '2', 'button', 'Add')]);
    const { action } = explorer.choose(explorer.candidates(controls('a'), verbs, false), 1);
    assert(action.kind === 'tap');
    const fresh = controls('b');
    expect(relocateDescriptor(action.target, fresh.nodes)).toEqual({ kind: 'found', id: 'b2' });
    expect(explorer.choose(explorer.candidates(fresh, verbs, false)).id).toBe('b1');
    expect(explorer.states).toBe(1);
  });
});
