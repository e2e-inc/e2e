import type { Context } from '@oxlint/plugins';
import { isCallback, rule, unwrap, type Callback, type Node } from './ast.ts';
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

function rowWidth(rows: Node | undefined): number | undefined {
  if (rows?.type !== 'ArrayExpression') return undefined;
  if (!rows.elements.every((row) => row?.type === 'ArrayExpression')) return 1;
  const widths = new Set(rows.elements.map((row) => row.elements.length));
  if (widths.size === 1) return widths.values().next().value;
  return undefined;
}

function checkUse(context: Context, fn: Callback): void {
  const param = fn.params[1];
  const binding = param?.type === 'Identifier' ? context.sourceCode.getScope(fn).set.get(param.name) : undefined;
  let called = false;
  for (const { identifier } of binding?.references ?? []) {
    const call = identifier.parent;
    if (call.type !== 'CallExpression' || call.callee !== identifier) continue;
    called = true;
    const parent = call.parent;
    if (parent.type === 'AwaitExpression' || parent.type === 'ReturnStatement' || parent.type === 'ArrowFunctionExpression') continue;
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
      checkPattern(context, fn, rowWidth(tableRows(node, bindings)));
    } else {
      checkPattern(context, fn, entry?.name === 'test.for()' ? 1 : 0);
    }
  },
}));
