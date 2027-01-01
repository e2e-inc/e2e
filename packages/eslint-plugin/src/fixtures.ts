import type { Context } from '@oxlint/plugins';
import { isCallback, key, rule, unwrap, type Bindings, type Callback, type Call, type Node } from './ast.ts';
import { hook, registration, tableRows } from './registration.ts';

function checkPattern(context: Context, callback: Callback, index: number | undefined): void {
  const rest = callback.params.find((item) => item.type === 'RestElement');
  const param = rest ?? (index === undefined ? undefined : callback.params[index]);
  if (!param) return;
  if (param.type !== 'ObjectPattern') {
    context.report({ node: param, message: 'Destructure fixtures by name, for example ({ screen }), or omit the unused parameter.' });
    return;
  }
  for (const prop of param.properties) {
    if (prop.type === 'RestElement' || prop.computed) {
      context.report({ node: prop, message: 'List fixtures by name. Rest properties and computed keys are unsupported.' });
    }
  }
}

function expandRows(rows: Node | undefined, bindings: Bindings, depth = 0): Node[] | undefined {
  if (rows?.type !== 'ArrayExpression' || depth > 8) return undefined;
  const items: Node[] = [];
  for (const element of rows.elements) {
    if (!element) return undefined;
    if (element.type === 'SpreadElement') {
      const spread = expandRows(bindings.staticValue(element.argument), bindings, depth + 1);
      if (!spread) return undefined;
      items.push(...spread);
    } else {
      const resolved = bindings.staticValue(element);
      if (!resolved) return undefined;
      items.push(resolved);
    }
  }
  return items;
}

function rowWidth(rows: Node | undefined, bindings: Bindings): number | undefined {
  const expanded = expandRows(rows, bindings);
  if (!expanded?.length) return undefined;
  const widths = new Set<number>();
  for (const row of expanded) {
    if (row.type === 'ArrayExpression') {
      const items = expandRows(row, bindings);
      if (!items) return undefined;
      widths.add(items.length);
    } else if (row.type === 'ObjectExpression' || row.type === 'Literal' || row.type === 'TemplateLiteral') {
      return 1;
    } else {
      return undefined;
    }
  }
  if (widths.size === 1) return widths.values().next().value;
  return undefined;
}

const promiseChains = new Set(['then', 'catch', 'finally']);
const promiseCombinators = new Set(['all', 'allSettled']);

function isPromiseCombinator(node: Node, array: Node): boolean {
  if (node.type !== 'CallExpression' || node.arguments[0] !== array) return false;
  if (node.callee.type !== 'MemberExpression' || node.callee.object.type !== 'Identifier') return false;
  return node.callee.object.name === 'Promise' && promiseCombinators.has(key(node.callee) ?? '');
}

function settled(call: Call): boolean {
  let current: Node = call;
  while (current.parent) {
    const parent: Node = current.parent;
    if (parent.type === 'AwaitExpression' || parent.type === 'ReturnStatement') return true;
    if (parent.type === 'ArrowFunctionExpression' && parent.body === current) return true;
    if (
      parent.type === 'ParenthesizedExpression' ||
      parent.type === 'TSAsExpression' ||
      parent.type === 'TSSatisfiesExpression' ||
      parent.type === 'TSNonNullExpression'
    ) {
      current = parent;
      continue;
    }
    if (parent.type === 'MemberExpression' && parent.object === current) {
      const outer: Node = parent.parent;
      if (outer.type === 'CallExpression' && outer.callee === parent && promiseChains.has(key(parent) ?? '')) {
        current = outer;
        continue;
      }
      return false;
    }
    if (parent.type === 'ArrayExpression' && isPromiseCombinator(parent.parent, parent)) {
      current = parent.parent;
      continue;
    }
    return false;
  }
  return false;
}

function checkUse(context: Context, fn: Callback): void {
  const param = fn.params[1];
  const binding = param?.type === 'Identifier' ? context.sourceCode.getScope(fn).set.get(param.name) : undefined;
  let called = false;
  for (const { identifier } of binding?.references ?? []) {
    const call = identifier.parent;
    if (call.type !== 'CallExpression' || call.callee !== identifier) {
      called = true;
      continue;
    }
    called = true;
    if (settled(call)) continue;
    context.report({ node: call, message: 'Await or return use(value) so teardown waits for the test.' });
  }
  if (!called) context.report({ node: fn, message: 'Call await use(value) to provide this fixture to the test.' });
}

function checkFixtures(context: Context, definitions: Node | undefined): void {
  if (definitions?.type !== 'ObjectExpression') return;
  for (const property of definitions.properties) {
    if (property.type !== 'Property') continue;
    const value = unwrap(property.value);
    const fn = value?.type === 'ArrayExpression' ? unwrap(value.elements[0]) : value;
    if (!isCallback(fn)) continue;
    checkPattern(context, fn, 0);
    checkUse(context, fn);
  }
}

export const validFixtures = rule('Destructure fixture dependencies and await use(value).', (context, bindings) => ({
  'CallExpression:exit'(node) {
    const method = bindings.path(node.callee);
    if (method === 'test.extend') {
      checkFixtures(context, bindings.staticValue(node.arguments[0]));
      return;
    }
    const fn = unwrap(node.arguments.at(-1));
    if (!isCallback(fn)) return;
    const entry = registration(node, bindings);
    if (!hook(method) && (!entry || entry.group)) return;
    if (entry?.name === 'test.each()') {
      checkPattern(context, fn, rowWidth(tableRows(node, bindings), bindings));
    } else {
      checkPattern(context, fn, entry?.name === 'test.for()' ? 1 : 0);
    }
  },
}));
