/** Native checkbox/radio assertions must read controls adopted from another document. */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProject, resultByTitle, runExisting, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';

const HTML = `<!doctype html>
<meta charset="utf-8">
<title>Adopted native checkbox state</title>
<h1>Native checkbox state</h1>
<iframe id="source" hidden></iframe>
<p role="status" aria-label="Fixture">loading</p>
<script>
  const source = document.querySelector('#source');
  const make = (owner, id, checked) => {
    const input = owner.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.setAttribute('data-testid', id);
    input.setAttribute('aria-label', id);
    input.checked = checked;
    return input;
  };
  const adopted = make(source.contentDocument, 'adopted-checked', true);
  const unchecked = make(source.contentDocument, 'adopted-unchecked', false);
  const native = make(document, 'native-checked', true);
  const imported = document.importNode(adopted, true);
  imported.id = 'imported-checked';
  imported.setAttribute('data-testid', imported.id);
  imported.setAttribute('aria-label', imported.id);
  imported.checked = true;
  const radio = source.contentDocument.createElement('input');
  radio.type = 'radio';
  radio.checked = true;
  radio.id = 'adopted-radio';
  radio.setAttribute('data-testid', radio.id);
  radio.setAttribute('aria-label', radio.id);
  // appendChild adopts across documents; the original prototypes stay attached.
  document.body.append(native, adopted, unchecked, imported, radio);
  document.querySelector('[role=status]').textContent = 'ready';
</script>
`;

const SUITE = `import { test, expect } from 'e2e';

test.beforeEach(async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByRole('status', 'Fixture')).toHaveText('ready');
});

test('control: the browser confirms ownership, checked state and prototypes', async ({ context }) => {
  const facts = await context.evaluate(() => Object.fromEntries(
    ['native-checked', 'adopted-checked', 'adopted-unchecked', 'imported-checked', 'adopted-radio'].map(id => {
      const el = document.getElementById(id) as HTMLInputElement;
      return [id, { checked: el.checked, ownerIsMain: el.ownerDocument === document, mainPrototype: el instanceof HTMLInputElement }];
    }),
  ));
  expect(facts).toEqual({
    'native-checked': { checked: true, ownerIsMain: true, mainPrototype: true },
    'adopted-checked': { checked: true, ownerIsMain: true, mainPrototype: false },
    'adopted-unchecked': { checked: false, ownerIsMain: true, mainPrototype: false },
    'imported-checked': { checked: true, ownerIsMain: true, mainPrototype: true },
    'adopted-radio': { checked: true, ownerIsMain: true, mainPrototype: false },
  });
});

test('control: an ordinary checked checkbox is checked', async ({ screen }) => {
  await expect(screen.getByTestId('native-checked')).toBeChecked();
});

test('control: an imported checked checkbox is checked', async ({ screen }) => {
  await expect(screen.getByTestId('imported-checked')).toBeChecked();
});

test('control: an adopted unchecked checkbox is unchecked', async ({ screen }) => {
  await expect(screen.getByTestId('adopted-unchecked')).not.toBeChecked();
});

test('an adopted checked checkbox satisfies both the role query and the assertion', async ({ screen }) => {
  const checked = screen.getByRole('checkbox', { name: 'adopted-checked', exact: true, checked: true });
  await expect(checked).toHaveCount(1);
  await expect(checked).toBeChecked();
  expect(await checked.isChecked()).toBe(true);
});

test('a negative assertion rejects an adopted checked checkbox', async ({ screen }) => {
  const checked = screen.getByTestId('adopted-checked');
  let assertionFailed = false;
  try {
    await expect(checked).not.toBeChecked();
  } catch (error) {
    if ((error as { code?: string }).code !== 'ASSERTION_FAILED') throw error;
    assertionFailed = true;
  }
  expect(assertionFailed, 'not.toBeChecked must reject a checkbox the browser reports as checked').toBe(true);
});

test('an adopted native radio is reported as checked', async ({ screen }) => {
  await expect(screen.getByRole('radio', { name: 'adopted-radio', checked: true })).toHaveCount(1);
  const radio = screen.getByTestId('adopted-radio');
  await expect(radio).toBeChecked();
  expect(await radio.isChecked()).toBe(true);
});
`;

describe('native checked state after cross-document adoption', () => {
  let server: Server;
  let project: FixtureProject;
  let outcome: RunOutcome;

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(HTML);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('fixture server has no TCP address');
    project = createProject({ 'tests/adopted-native-checked.e2e.ts': SUITE });
    outcome = await runExisting(project, {
      appUrl: `http://127.0.0.1:${address.port}`,
      config: { cache: 'off', retries: 0, assertionTimeout: 500, trace: 'off' },
    });
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.results).toHaveLength(7);
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    if (server !== undefined) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    'control: the browser confirms ownership, checked state and prototypes',
    'control: an ordinary checked checkbox is checked',
    'control: an imported checked checkbox is checked',
    'control: an adopted unchecked checkbox is unchecked',
    'an adopted checked checkbox satisfies both the role query and the assertion',
    'a negative assertion rejects an adopted checked checkbox',
    'an adopted native radio is reported as checked',
  ])('%s', (title) => {
    const result = resultByTitle(outcome, title);
    expect(result.attempts[0]?.error, title).toBeUndefined();
    expect(result.status, title).toBe('passed');
  });
});
