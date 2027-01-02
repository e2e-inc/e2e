import { describe, expect, it } from 'vitest';
import { defineEngine, LOCATOR_ACTION_KINDS, type LocatorAction, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { ExecutorObservation, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';

const RENDER_DELAY_MS = 400;
const EDITOR_URL = 'https://fixture.test/editor';

interface Field {
  readonly role?: string;
  readonly focused?: boolean;
  readonly expanded?: boolean;
  readonly readonly?: boolean;
}

interface FakeApp {
  readonly engine: ReturnType<typeof defineEngine>;
  readonly betweenMs: () => number;
  readonly sawSavedBeforeFollowUp: () => boolean;
}

function app(field: Field, reacts: (action: LocatorAction) => boolean): FakeApp {
  let renderedAt: number | undefined;
  let savedObserved = false;
  let done = false;
  let firstEndedAt: number | undefined;
  let followUpDelayMs = 0;
  let savedBeforeFollowUp = false;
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
  const finished: SemanticNode = { ref: { id: 'done', revision: '' }, role: 'status', text: 'Done' };
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    appIdentity: () => 'fake',
    start: startWith({
      observe: async () => {
        const nodes: SemanticNode[] = [editor, save];
        if (renderedAt !== undefined && Date.now() >= renderedAt) {
          savedObserved = true;
          nodes.push(status);
        }
        if (done) nodes.push(finished);
        return snapshot(nodes, { location: EDITOR_URL });
      },
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref, action) => {
        if (firstEndedAt !== undefined && ref.id === 'save' && action.kind === 'tap') {
          followUpDelayMs = Date.now() - firstEndedAt;
          savedBeforeFollowUp = savedObserved;
          done = true;
          return;
        }
        if (reacts(action)) renderedAt = Date.now() + RENDER_DELAY_MS;
        firstEndedAt = Date.now();
      },
    }),
  });
  return {
    engine,
    betweenMs: () => followUpDelayMs,
    sawSavedBeforeFollowUp: () => savedBeforeFollowUp,
  };
}

async function liveLookAfter(
  fake: Pick<FakeApp, 'engine'>,
  act: (actions: StepExecutorContext['actions']) => Promise<void>,
): Promise<ExecutorObservation> {
  let after: ExecutorObservation | undefined;
  const { fixtures } = await attemptFixtures(fake.engine, {
    config: {
      agents: {
        default: {
          executor: {
            name: 'test',
            async runStep(context) {
              await context.observe();
              await act(context.actions);
              after = await context.observe();
              return { status: 'passed', summary: 'done' };
            },
          },
        },
      },
    },
  });
  await fixtures.agent.act('edit the document');
  if (after === undefined) throw new Error('the step never looked after its action');
  return after;
}

runAgentStepsOnFakeTime();

describe('the change wait after an agent action', () => {
  it.each(['ArrowRight', 'Shift+ArrowRight', 'Shift+End'])(
    'still waits in a live agent step for a delayed render after %s on a focused text field',
    async (key) => {
      const after = await liveLookAfter(
        app({ focused: true }, (action) => action.kind === 'press'),
        (actions) => actions.press({ id: 'editor' }, key),
      );
      expect(after.text).toContain('Saved');
    },
  );

  it('still waits in a live agent step for a delayed render after a tap on a button', async () => {
    const after = await liveLookAfter(
      app({ focused: true }, (action) => action.kind === 'tap'),
      (actions) => actions.tap({ id: 'save' }),
    );
    expect(after.text).toContain('Saved');
  });

  it('still waits in a live agent step for a delayed render after switching tabs', async () => {
    let switchedAt: number | undefined;
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'web',
      appIdentity: () => 'fake',
      start: startWith({
        screens: {
          list: async () => ({ screens: [{ id: 'one', title: 'Tab 1' }, { id: 'two', title: 'Tab 2' }] }),
          focus: async () => { switchedAt = Date.now() + RENDER_DELAY_MS; },
          close: async () => undefined,
        },
        observe: async () => {
          const nodes: SemanticNode[] = switchedAt !== undefined && Date.now() >= switchedAt
            ? [{ ref: { id: 'ready', revision: '' }, role: 'status', text: 'Tab 2 ready' }]
            : [{ ref: { id: 'loading', revision: '' }, role: 'status', text: 'Loading' }];
          return snapshot(nodes, { location: switchedAt === undefined ? EDITOR_URL : `${EDITOR_URL}/2` });
        },
      }),
    });
    const after = await liveLookAfter({ engine }, (actions) => actions.switchTab(1));
    expect(after.text).toContain('Tab 2 ready');
  });
});
