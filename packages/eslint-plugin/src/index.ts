import pkg from '../package.json' with { type: 'json' };
import { noAgentInterpolation, noSecretLeak, validAgentParams } from './agent.ts';
import { expectExpect, noConditionalExpect, noStandaloneExpect } from './assertions.ts';
import { missingAwait, noAwaitLocator, noScreenPause, preferWebFirstAssertions } from './async.ts';
import { noDuplicateTitles, noFocusedTests, noSkippedTests, validTestModifiers, validTitle } from './collection.ts';
import { validFixtures } from './fixtures.ts';
import { noTestSleep } from './sleep.ts';

function publicRules<K extends string>(entries: Record<K, Rule>): Record<K, Rule> {
  return entries;
}

export const rules = publicRules({
  'no-focused-tests': noFocusedTests,
  'no-skipped-tests': noSkippedTests,
  'no-duplicate-titles': noDuplicateTitles,
  'valid-title': validTitle,
  'valid-test-modifiers': validTestModifiers,
  'valid-fixtures': validFixtures,
  'expect-expect': expectExpect,
  'no-standalone-expect': noStandaloneExpect,
  'no-conditional-expect': noConditionalExpect,
  'missing-await': missingAwait,
  'prefer-web-first-assertions': preferWebFirstAssertions,
  'no-await-locator': noAwaitLocator,
  'no-screen-pause': noScreenPause,
  'no-test-sleep': noTestSleep,
  'no-agent-interpolation': noAgentInterpolation,
  'valid-agent-params': validAgentParams,
  'no-secret-leak': noSecretLeak,
});

type Visitor = { visit(node: { type: string }): void }['visit'];

interface Rule {
  meta: { type: 'problem' | 'suggestion' | 'layout' };
  create(context: { sourceCode: object; options: readonly unknown[] }): Record<string, Visitor | undefined>;
}

type Severities = Record<`e2e/${keyof typeof rules}`, 'error' | 'warn'>;
const strict = Object.fromEntries(Object.keys(rules).map((key) => ['e2e/' + key, 'error'])) as Severities;
const recommended: Severities = { ...strict, 'e2e/no-skipped-tests': 'warn', 'e2e/expect-expect': 'warn' };
const files = ['**/*.e2e.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'];

const fixturePattern: ['error', { allowObjectPatternsAsParameters: true }] = ['error', { allowObjectPatternsAsParameters: true }];

type FlatConfig = {
  name: string;
  files: string[];
  plugins: { e2e: Plugin };
  rules: Severities & { 'no-empty-pattern': typeof fixturePattern };
};

function flat(name: string, severities: Severities): FlatConfig {
  return { name, files, plugins: { e2e: plugin }, rules: { ...severities, 'no-empty-pattern': fixturePattern } };
}

function oxlint(severities: Severities) {
  return {
    jsPlugins: [{ name: 'e2e', specifier: pkg.name }],
    overrides: [{ files, rules: { ...severities, 'eslint/no-empty-pattern': fixturePattern } }],
  };
}

interface Plugin {
  meta: { name: string; version: string };
  rules: typeof rules;
  configs: typeof configs;
}

export const plugin: Plugin = {
  meta: { name: 'e2e', version: pkg.version },
  rules,
  get configs() {
    return configs;
  },
};

export const configs = {
  recommended: flat('e2e/recommended', recommended),
  strict: flat('e2e/strict', strict),
  oxlint: oxlint(recommended),
  oxlintStrict: oxlint(strict),
};

export default plugin;
