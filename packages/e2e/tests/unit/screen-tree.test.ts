/**
 * `screen.tree` and `screen.debug`: one observation of the whole screen,
 * rendered the way the agent reads it, as a screen step. Scoped screens and
 * locators refuse, since the tree is never scoped.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';

const LIST: SemanticNode = {
  ref: { id: 'list', revision: '' },
  role: 'list',
  name: 'Todos',
  children: [{ ref: { id: 'milk', revision: '' }, role: 'checkbox', name: 'Milk', states: { checked: true } }],
};
const ADD: SemanticNode = { ref: { id: 'add', revision: '' }, role: 'button', name: 'Add' };

function todoScreen() {
  const observe = vi.fn(() => snapshot([LIST, ADD]));
  return { ...screenOver({ locate: () => [ADD], observe, timeoutMs: 2_000 }), observe };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('screen.tree', () => {
  it('reads again when the engine says a read is to be taken again, as a window closing while it was read is', async () => {
    const { EngineError } = await import('@e2e-dev/core/lib/engine/index');
    let reads = 0;
    const observe = vi.fn(() => {
      reads += 1;
      if (reads === 1) throw new EngineError('NODE_STALE', 'the window closed while it was read', { retryable: true });
      return snapshot([ADD]);
    });
    const { screen } = screenOver({ locate: () => [ADD], observe, timeoutMs: 2_000 });
    expect(await screen.tree()).toMatch(/#add button "Add"/);
    expect(observe).toHaveBeenCalledTimes(2);
  });

  it('renders one observation, children indented, as a screen step', async () => {
    const { screen, steps, observe } = todoScreen();
    const tree = await screen.tree();
    expect(tree.split('\n')).toEqual([
      expect.stringMatching(/^#root root/),
      expect.stringMatching(/^ #list list "Todos"/),
      expect.stringMatching(/^ {2}#milk checkbox "Milk" \[checked\]/),
      expect.stringMatching(/^ #add button "Add"/),
    ]);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(steps.all()).toEqual([expect.objectContaining({ kind: 'screen', api: 'screen.tree', status: 'passed' })]);
  });

  it('refuses on a locator, before observing', async () => {
    const { screen, observe } = todoScreen();
    const locator = screen.getByRole('list') as unknown as { tree(): Promise<string> };
    await expect(locator.tree()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(observe).not.toHaveBeenCalled();
  });

  it('refuses an unknown option', async () => {
    const { screen } = todoScreen();
    await expect(screen.tree({ depth: 1 } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('screen.debug', () => {
  it('prints the tree to the test output', async () => {
    const { screen, steps } = todoScreen();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await screen.debug();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toBe(await screen.tree());
    expect(steps.all()[0]).toMatchObject({ kind: 'screen', api: 'screen.debug', status: 'passed' });
  });
});
