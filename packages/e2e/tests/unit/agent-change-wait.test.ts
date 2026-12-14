/**
 * The change wait an agent action arms before the next settled look. A key
 * that only moves the caret in the text field that already holds focus arms
 * none: its effect shows on the first capture, and a key with nowhere to go
 * (`Shift+End` at the end of the text) would otherwise cost the whole
 * window. Every other action still waits for the screen to leave the shape
 * it acted on, so a delayed render is read, not the screen before it.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, LOCATOR_ACTION_KINDS, type LocatorAction, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { ExecutorObservation, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

/** How long after an action the fake app renders its effect: well inside the change wait, well past a held-still look. */
const RENDER_DELAY_MS = 400;

interface Field {
  readonly role?: string;
  readonly focused?: boolean;
  readonly expanded?: boolean;
  readonly readonly?: boolean;
}

/**
 * An app with one text field and a Save button. `reacts` decides whether an
 * action renders a "Saved" status `RENDER_DELAY_MS` after it returns, as a
 * submit or a fetch-backed control does.
 */
function app(field: Field, reacts: (action: LocatorAction) => boolean) {
  let renderedAt: number | undefined;
  const editor: SemanticNode = {
    ref: { id: 'editor', revision: '' },
    role: field.role ?? 'textbox',
    text: 'release approved',
    states: {
      ...(field.focused === true ? { focused: true } : {}),
      ...(field.expanded === undefined ? {} : { expanded: field.expanded }),
      ...(field.readonly === true ? { readonly: true } : {}),
    },
  };
  const save: SemanticNode = { ref: { id: 'save', revision: '' }, role: 'button', name: 'Save' };
  const status: SemanticNode = { ref: { id: 'status', revision: '' }, role: 'status', text: 'Saved' };
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      observe: async () => snapshot(renderedAt !== undefined && Date.now() >= renderedAt ? [editor, save, status] : [editor, save]),
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (_ref, action) => {
        if (reacts(action)) renderedAt = Date.now() + RENDER_DELAY_MS;
      },
    }),
  });
  return engine;
}

/** Runs one step that observes, acts once, and observes again; returns the second look and how long it took. */
async function lookAfter(
  engine: ReturnType<typeof app>,
  act: (actions: StepExecutorContext['actions']) => Promise<void>,
): Promise<{ readonly after: ExecutorObservation; readonly ms: number }> {
  let result: { after: ExecutorObservation; ms: number } | undefined;
  const { fixtures } = await attemptFixtures(engine, {
    config: {
      agents: {
        default: {
          executor: {
            name: 'test',
            async runStep(context) {
              await context.observe();
              await act(context.actions);
              const started = Date.now();
              const after = await context.observe();
              result = { after, ms: Date.now() - started };
              return { status: 'passed', summary: 'done' };
            },
          },
        },
      },
    },
  });
  await fixtures.agent.act('edit the document');
  if (result === undefined) throw new Error('the step never looked after its action');
  return result;
}

describe('the change wait after an agent action', () => {
  it.each(['Shift+End', 'ArrowLeft', 'Control+Shift+ArrowLeft', 'Home', 'Control+a', 'Meta+a'])(
    'arms none after %s on the focused text field, which changed nothing',
    async (key) => {
      const { ms } = await lookAfter(app({ focused: true }, () => false), (actions) => actions.press({ id: 'editor' }, key));
      expect(ms).toBeLessThan(RENDER_DELAY_MS);
    },
  );

  it('arms none after a caret key on a focused search field, which changed nothing', async () => {
    const { ms } = await lookAfter(app({ role: 'searchbox', focused: true }, () => false), (actions) => actions.press({ id: 'editor' }, 'End'));
    expect(ms).toBeLessThan(RENDER_DELAY_MS);
  });

  it('still waits for a delayed render after a tap on a button', async () => {
    const { after, ms } = await lookAfter(app({ focused: true }, (action) => action.kind === 'tap'), (actions) => actions.tap({ id: 'save' }));
    expect(after.text).toContain('Saved');
    expect(ms).toBeGreaterThanOrEqual(RENDER_DELAY_MS - 50);
  });

  it.each([
    ['a submit key on the focused field', { focused: true }, 'Enter'],
    ['a key that moves through suggestions', { focused: true }, 'ArrowDown'],
    ['a key with Alt held, a browser\'s back', { focused: true }, 'Alt+ArrowLeft'],
    ['select all with Shift held', { focused: true }, 'Control+Shift+a'],
    ['a caret key on a field without focus', {}, 'ArrowLeft'],
    ['a caret key on a combobox', { role: 'combobox', focused: true }, 'ArrowLeft'],
    ['a caret key on a field that reports an expand state', { focused: true, expanded: false }, 'ArrowLeft'],
    ['a caret key on a read-only field', { focused: true, readonly: true }, 'ArrowLeft'],
  ] satisfies readonly (readonly [string, Field, string])[])('still waits for a delayed render after %s', async (_name, field, key) => {
    const { after } = await lookAfter(app(field, (action) => action.kind === 'press'), (actions) => actions.press({ id: 'editor' }, key));
    expect(after.text).toContain('Saved');
  });

  it('still waits for a delayed render after a tap on the focused field, where a device may open its edit menu', async () => {
    const { after } = await lookAfter(app({ focused: true }, (action) => action.kind === 'tap'), (actions) => actions.tap({ id: 'editor' }));
    expect(after.text).toContain('Saved');
  });
});
