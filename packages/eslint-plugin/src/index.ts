import pkg from '../package.json' with { type: 'json' };
import { noFocusedTests, noScreenPause, preferWebFirstAssertions, validAgentParams } from './rules.ts';
import { noTestSleep } from './sleep.ts';

function publicRules<K extends string>(entries: Record<K, Rule>): Record<K, Rule> {
  return entries;
}

const rules = publicRules({
  'no-focused-tests': noFocusedTests,
  'no-screen-pause': noScreenPause,
  'no-test-sleep': noTestSleep,
  'prefer-web-first-assertions': preferWebFirstAssertions,
  'valid-agent-params': validAgentParams,
});

type Visitor = { visit(node: { type: string }): void }['visit'];

interface Rule {
  meta: { type: 'problem' | 'suggestion' | 'layout' };
  create(context: { sourceCode: object; options: readonly unknown[] }): Record<string, Visitor | undefined>;
}

type Severities = Record<`e2e/${keyof typeof rules}`, 'error'>;
const recommended = Object.fromEntries(Object.keys(rules).map((key) => ['e2e/' + key, 'error'])) as Severities;
type EmptyPattern = ['error', { allowObjectPatternsAsParameters: true }];
const emptyPattern: EmptyPattern = ['error', { allowObjectPatternsAsParameters: true }];
const files = ['**/*.e2e.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'];

type FlatConfig = {
  name: string;
  files: string[];
  plugins: { e2e: Plugin };
  rules: Severities & { 'no-empty-pattern': EmptyPattern };
};

function flat(): FlatConfig {
  return {
    name: 'e2e/recommended',
    files,
    plugins: { e2e: plugin },
    rules: { 'no-empty-pattern': emptyPattern, ...recommended },
  };
}

interface Plugin {
  meta: { name: string; version: string };
  rules: typeof rules;
  configs: typeof configs;
}

const plugin: Plugin = {
  meta: { name: 'e2e', version: pkg.version },
  rules,
  get configs() {
    return configs;
  },
};

const configs = {
  recommended: flat(),
  oxlint: {
    jsPlugins: [{ name: 'e2e', specifier: pkg.name }],
    overrides: [{ files, rules: { 'eslint/no-empty-pattern': emptyPattern, ...recommended } }],
  },
};

export default plugin;
