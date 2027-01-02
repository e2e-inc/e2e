import { key, literal, option, rule, unwrap, type Bindings, type Call, type Node } from './ast.ts';

const focusedCalls = new Set([
  'test', 'test.only', 'test.skip', 'test.fixme', 'test.fail', 'test.setup',
  'test.each()', 'test.for()', 'test.skipIf()', 'test.runIf()',
  'describe', 'describe.only', 'describe.skip', 'describe.fail',
]);

export const noFocusedTests = rule('Disallow focused tests and groups.', (context, bindings) => ({
  CallExpression(node) {
    const name = bindings.path(node.callee);
    if (!name || !focusedCalls.has(name)) return;
    const options = node.arguments.length > 2 ? bindings.staticValue(node.arguments[1]) : undefined;
    const only = option(options, 'only');
    if (only?.type === 'Literal' && only.value === true) {
      context.report({ node: only, message: 'Remove only: true to run the full suite.' });
    }
    if (name !== 'test.only' && name !== 'describe.only') return;
    const callee = node.callee;
    const removable = callee.type === 'MemberExpression' && context.sourceCode.text.slice(callee.object.range[1], callee.range[1]) === '.only';
    context.report({
      node: callee,
      message: 'Remove .only to run the full suite.',
      suggest: removable ? [{
        desc: 'Remove .only.',
        fix: (fixer) => fixer.removeRange([callee.object.range[1], callee.range[1]]),
      }] : [],
    });
  },
}), { hasSuggestions: true });

export const noScreenPause = rule('Keep interactive pauses out of CI.', (context, bindings) => ({
  CallExpression(node) {
    const callee = unwrap(node.callee);
    if (callee?.type !== 'MemberExpression' || key(callee) !== 'pause' || bindings.path(callee.object) !== 'screen') return;
    context.report({ node, message: 'Remove screen.pause() before committing; it fails in CI with PAUSE_UNAVAILABLE.' });
  },
}));

const factories = new Set([
  'getByRole', 'getByText', 'getByLabel', 'getByTestId', 'getByPlaceholder', 'getByDisplayValue',
  'locator', 'frameLocator', 'filter', 'first', 'last', 'nth', 'and', 'or', 'within',
]);

function isLocator(value: Node, bindings: Bindings, depth = 0): boolean {
  const node = unwrap(value);
  if (!node || depth > 12) return false;
  if (node.type === 'CallExpression') {
    if (node.callee.type === 'MemberExpression') {
      const method = key(node.callee) ?? '';
      return factories.has(method) && isLocator(node.callee.object, bindings, depth + 1);
    }
    const bound = bindings.path(node.callee);
    return !!bound?.startsWith('screen.') && factories.has(bound.slice('screen.'.length));
  }
  if (bindings.path(node) === 'screen') return true;
  if (node.type !== 'Identifier') return false;
  const init = bindings.init(node);
  return !!init && isLocator(init, bindings, depth + 1);
}

const states = new Map([
  ['isVisible', ['toBeVisible', 'toBeHidden']],
  ['isHidden', ['toBeHidden', 'toBeVisible']],
  ['isEnabled', ['toBeEnabled', 'toBeDisabled']],
  ['isDisabled', ['toBeDisabled', 'toBeEnabled']],
  ['isChecked', ['toBeChecked', 'not.toBeChecked']],
  ['isEditable', ['toBeEditable', 'not.toBeEditable']],
]);
const values = new Map([
  ['textContent', 'toHaveText'], ['inputValue', 'toHaveValue'], ['getAttribute', 'toHaveAttribute'], ['count', 'toHaveCount'],
]);

function retryMatcher(read: string, matcher: string, expected: Node | undefined, negated: boolean): string | undefined {
  const state = states.get(read);
  const equality = matcher === 'toBe' || matcher === 'toEqual';
  if (state) {
    if (matcher === 'toBeTruthy' || matcher === 'toBeFalsy') return state[(matcher === 'toBeTruthy') !== negated ? 0 : 1];
    if (!equality || expected?.type !== 'Literal' || typeof expected.value !== 'boolean') return undefined;
    return state[expected.value !== negated ? 0 : 1];
  }
  const nullValue = matcher === 'toBeNull' || (equality && expected?.type === 'Literal' && expected.value === null);
  if (nullValue && read === 'getAttribute') return negated ? 'toHaveAttribute' : 'not.toHaveAttribute';
  if (nullValue || (equality && expected?.type === 'Identifier' && expected.name === 'undefined')) return undefined;
  const valueMatcher = read === 'textContent' && matcher === 'toContain' ? 'toContainText' : undefined;
  const retry = equality ? values.get(read) : valueMatcher;
  if (!retry) return undefined;
  return negated ? 'not.' + retry : retry;
}

function parseExpect(call: Call, bindings: Bindings) {
  const callee = unwrap(call.callee);
  if (callee?.type !== 'MemberExpression') return undefined;
  let base = unwrap(callee.object);
  let negated = false;
  while (base?.type === 'MemberExpression' && key(base) === 'not') {
    negated = !negated;
    base = unwrap(base.object);
  }
  if (base?.type !== 'CallExpression') return undefined;
  const name = bindings.path(base.callee);
  if (name !== 'expect' && name !== 'expect.soft') return undefined;
  return { negated, matcher: key(callee), actual: unwrap(base.arguments[0]) };
}

export const preferWebFirstAssertions = rule('Use retrying locator assertions instead of checking a single read.', (context, bindings) => ({
  CallExpression(node) {
    const check = parseExpect(node, bindings);
    if (!check?.matcher || check.actual?.type !== 'AwaitExpression') return;
    const read = unwrap(check.actual.argument);
    if (read?.type !== 'CallExpression' || read.callee.type !== 'MemberExpression') return;
    const method = key(read.callee);
    if (!method || !isLocator(read.callee.object, bindings)) return;
    const matcher = retryMatcher(method, check.matcher, unwrap(node.arguments[0]), check.negated);
    if (!matcher) return;
    context.report({ node, message: `Use await expect(locator).${matcher}(...) so the assertion retries instead of reading ${method}() once.` });
  },
}));

const paramAgentCalls = new Set(['agent.act', 'agent.assert', 'agent.waitFor']);

function staticKeys(value: Node | undefined): Set<string> | undefined {
  if (!value) return new Set();
  if (value.type !== 'ObjectExpression') return undefined;
  const names = value.properties.map(key);
  return names.every((name) => name !== undefined) ? new Set(names) : undefined;
}

function fromUnique(node: Node, bindings: Bindings): boolean {
  const value = unwrap(node);
  if (!value) return false;
  const init = value.type === 'Identifier' ? bindings.init(value) : value;
  return init?.type === 'CallExpression' && bindings.path(init.callee) === 'unique';
}

export const validAgentParams = rule('Keep agent instructions static, supply referenced params, and preserve unique() values.', (context, bindings) => ({
  CallExpression(node) {
    const method = bindings.path(node.callee);
    if (!method || !paramAgentCalls.has(method)) return;
    const arg = node.arguments[0];
    const instruction = bindings.staticValue(arg);
    const interpolated =
      (instruction?.type === 'TemplateLiteral' && instruction.expressions.length > 0) ||
      (instruction?.type === 'BinaryExpression' && instruction.operator === '+' && literal(instruction) === undefined);
    if (arg && interpolated) {
      context.report({ node: arg, message: 'Keep the instruction static and pass dynamic values through {name} and params.' });
      return;
    }
    const options = bindings.staticValue(node.arguments[1]);
    const params = bindings.staticValue(option(options, 'params'));
    if (method === 'agent.act' && params?.type === 'ObjectExpression') {
      for (const prop of params.properties) {
        if (prop.type !== 'Property') continue;
        const value = unwrap(prop.value);
        if (value?.type === 'MemberExpression' && key(value) === 'value' && fromUnique(value.object, bindings)) {
          context.report({ node: value, message: 'Pass the unique() value directly. Reading .value loses the replay cache slot.' });
        }
      }
    }
    const text = literal(instruction);
    if (!arg || !text || (!params && !staticKeys(options))) return;
    const names = staticKeys(params);
    if (!names) return;
    const missing = new Set<string>();
    for (const [, name] of text.matchAll(/\{([a-zA-Z_$][\w$]*)\}/gu)) {
      if (name && !names.has(name)) missing.add(name);
    }
    if (missing.size) context.report({ node: arg, message: `Supply the missing agent params: ${[...missing].join(', ')}.` });
  },
}));
