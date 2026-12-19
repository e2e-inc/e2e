/** Core scrolling against the mobile engine over a scripted accessibility client. */
import { launch } from '@e2e-dev/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawNode } from '../../src/nodes.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { autoAdvanceTimers } from '../helpers/engine.ts';
import { harness } from '../helpers/harness.ts';

describe('scrollUntilVisible after submitting a mobile form', () => {
  beforeEach(autoAdvanceTimers);
  afterEach(() => vi.useRealTimers());

  it.each([
    ['ios', 'list'],
    ['ios', 'screen'],
    ['android', 'list'],
    ['android', 'screen'],
  ] as const)('does not swipe on %s when the row appears before the %s swipe', async (platform, scope) => {
    const h = harness({ platform, transition: 120 });
    const root = SETTINGS_NODES[0]!;
    const list: RawNode = {
      ref: '@e2', index: 1, parentIndex: 0, depth: 1,
      type: platform === 'android' ? 'android.widget.ScrollView' : 'scroll-view',
      identifier: 'list', rect: { x: 0, y: 75, width: 390, height: 600 },
    };
    const row: RawNode = {
      ref: '@e3', index: 2, parentIndex: 1, depth: 2,
      type: platform === 'android' ? 'android.widget.TextView' : 'static-text',
      identifier: 'row-103', label: 'Row 103', rect: { x: 20, y: 220, width: 350, height: 44 },
    };
    const submit: RawNode = {
      ref: '@e4', index: 1, parentIndex: 0, depth: 1,
      type: platform === 'android' ? 'android.widget.Button' : 'button',
      identifier: 'submit', label: 'Submit', rect: { x: 20, y: 300, width: 350, height: 44 },
    };
    let submitted = false;
    let readsAfterSubmit = 0;
    h.fake.respond('interactions.press', () => { submitted = true; });
    // The form covers the list until it closes. The screen scroll reads the
    // target, then the list is back; the list scroll also looks for its
    // container once while the form is still up.
    const readsUnderForm = scope === 'list' ? 2 : 1;
    h.fake.respond('capture.snapshot', () => {
      const closed = submitted && ++readsAfterSubmit > readsUnderForm;
      return { ...SETTINGS_SNAPSHOT, nodes: closed ? [root, list, row] : [root, submit] };
    });

    await using context = await launch(h.engine, { app: { bundleId: 'com.apple.Preferences' } });
    await context.app.open();
    const { screen } = context;
    await screen.getByTestId('submit').tap();
    expect(submitted).toBe(true);
    const target = screen.getByTestId('row-103');
    const scroll = scope === 'list' ? screen.getByTestId('list') : screen;

    await scroll.scrollUntilVisible(target, { direction: 'up' });

    expect(await target.boundingBox()).toMatchObject({ y: 220 });
    expect(h.fake.methods()).not.toContain('interactions.pan');
  });
});
