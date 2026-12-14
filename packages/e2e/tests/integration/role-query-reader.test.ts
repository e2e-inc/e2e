import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { createProject, resultByTitle, runExisting, type FixtureProject } from '../helpers/run-project.ts';

const SUITE = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('scopes implicit landmarks', async ({ app, context, screen }) => {
  await app.open('/');
  await context.evaluate(() => {
    document.body.innerHTML =
      '<div role="article group"><header>Post header</header><footer>Post footer</footer></div>' +
      '<header>Site header</header><footer>Site footer</footer>' +
      '<div role="group article"><header>Group header</header></div>' +
      '<nav role="none"><header>Nav header</header></nav>' +
      '<section><footer>Section footer</footer></section>';
    const article = document.querySelector('[role="article group"]')!;
    article.attachShadow({ mode: 'closed' }).innerHTML = '<slot></slot><header>Shadow header</header>';
  });
  expect(await screen.getByRole('banner').allTextContents()).toEqual(['Site header', 'Group header', 'Nav header']);
  await expect(screen.getByText('Group header')).toHaveRole('banner');
  await expect(screen.getByText('Nav header')).toHaveRole('banner');
  await expect(screen.getByRole('contentinfo')).toHaveText('Site footer', { timeout: 1000 });
});

test('filters disabled state using the matcher rules', async ({ app, context, screen }) => {
  await app.open('/');
  await context.evaluate(() => {
    document.body.innerHTML =
      '<h2 aria-disabled="TrUe">Archived</h2><h2>Current</h2>' +
      '<div aria-disabled="true"><button>Inherited</button><button aria-disabled="false">Reset</button></div>' +
      '<fieldset disabled><legend><button>Legend</button></legend><button>Native</button></fieldset>' +
      '<form aria-label="Options" id="settings"><input name="matches"></form>';
    const host = document.createElement('div');
    document.querySelector('#settings')!.append(host);
    host.attachShadow({ mode: 'closed' }).innerHTML = '<button aria-disabled="true">Closed shadow</button>';
  });
  await expect(screen.getByRole('heading', { disabled: true })).toHaveText('Archived', { timeout: 1000 });
  await expect(screen.getByRole('heading', { disabled: true })).toBeDisabled();
  await expect(screen.getByRole('heading', { disabled: false })).toHaveText('Current');
  const disabled = screen.getByRole('button', { disabled: true });
  await expect(disabled).toHaveCount(3);
  await expect(disabled.nth(0)).toHaveText('Inherited');
  await expect(disabled.nth(1)).toHaveText('Native');
  const form = screen.getByRole('form', { name: 'Options', disabled: false });
  await expect(form.getByRole('button', { disabled: true })).toHaveText('Closed shadow');
  const enabled = screen.getByRole('button', { disabled: false });
  await expect(enabled).toHaveCount(2);
  await expect(enabled.nth(0)).toHaveText('Reset');
  await expect(enabled.nth(1)).toHaveText('Legend');
});
`;

describe('web role queries', () => {
  let app: FixtureApp;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/roles.e2e.ts': SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('agrees with the DOM reader', async () => {
    const outcome = await runExisting(project, { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', reporters: [] } });
    const results = ['scopes implicit landmarks', 'filters disabled state using the matcher rules'].map((title) => {
      const result = resultByTitle(outcome, title);
      return { title, status: result.status, error: result.attempts.at(-1)?.error?.message };
    });
    expect(results.map((result) => result.status), JSON.stringify(results)).toEqual(['passed', 'passed']);
  }, 120_000);
});
