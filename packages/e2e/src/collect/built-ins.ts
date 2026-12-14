/** The runner owns fixture discovery and scope on every platform. */
import type { ResolvedTarget } from '../config/project.ts';
import { didYouMean } from '@e2e-dev/core/lib/internal/suggest';
import type { FixtureScope, TestFixtures } from '../types/fixtures.ts';

export type BuiltInTarget = Pick<ResolvedTarget, 'name' | 'platform'>;

const scopes = {
  agent: 'test',
  app: 'test',
  screen: 'test',
  context: 'test',
  platform: 'worker',
  request: 'test',
  services: 'worker',
  session: 'test',
} satisfies Record<keyof TestFixtures | 'session', FixtureScope>;

export const BUILT_IN_NAMES: readonly string[] = Object.keys(scopes);

/** Every target has the same fixtures. */
export function builtInScope(name: string): FixtureScope | undefined {
  return Object.hasOwn(scopes, name) ? scopes[name as keyof typeof scopes] : undefined;
}

/** Fixtures other runners hand out, each pointed at the e2e way of doing the same thing. */
const FOREIGN_FIXTURE_HINTS: Readonly<Record<string, string>> = {
  page: 'there is no Playwright page: open the app with app.open() and find elements through screen; what only a browser does is on context, as the engine adds it',
  driver: 'there is no WebDriver session: drive the device through app, screen, and what the engine adds to context',
};

/**
 * Why a target has no fixture called `property`: the fixtures it does have
 * (`available`), and either the nearest name or, for a fixture another
 * runner hands out, the e2e way of doing the same thing.
 */
export function unknownFixtureMessage(targetName: string | undefined, property: string, available: readonly string[]): string {
  if (targetName === undefined) return `no fixture is called "${property}"`;
  const foreign = FOREIGN_FIXTURE_HINTS[property];
  const hint = foreign === undefined ? didYouMean(property, available) : `; ${foreign}`;
  return `target "${targetName}" has no "${property}" fixture; available: ${available.join(', ')}${hint}`;
}
