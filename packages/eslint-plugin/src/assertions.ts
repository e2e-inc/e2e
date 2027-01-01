import { ancestors, config, inBranch, isCallback, key, rule, unwrap, type Bindings, type Callback, type Node } from './ast.ts';
import { enclosing, registration, skippedByCondition, unconditional } from './registration.ts';

export function isExpect(path: string | undefined): boolean {
  return path === 'expect' || path === 'expect.soft' || path === 'expect.poll';
}

function customName(node: Node): string | undefined {
  if (node.type === 'Identifier') return node.name;
  if (node.type !== 'MemberExpression') return undefined;
  const name = key(node);
  const base = customName(node.object);
  if (name && base) return base + '.' + name;
  return undefined;
}

function localHelper(callee: Node, bindings: Bindings): Callback | undefined {
  const name = unwrap(callee);
  if (name?.type !== 'Identifier') return undefined;
  const declaration = bindings.variable(name)?.defs[0]?.node;
  if (declaration?.type === 'FunctionDeclaration') return declaration;
  const init = bindings.staticValue(name);
  return isCallback(init) ? init : undefined;
}

export const expectExpect = rule('Require an assertion in each runnable test.', (context, bindings) => {
  const extra = config(context).assertFunctionNames;
  const names = new Set(Array.isArray(extra) ? extra : []);
  const tests = new Map<Callback, Node>();
  const asserting = new Set<Callback>();
  const callers = new Map<Callback, Set<Callback>>();
  return {
    CallExpression(node) {
      const entry = registration(node, bindings);
      if (entry?.callback && !entry.group && !entry.skipped && !['test.setup', 'test.todo'].includes(entry.name)) {
        if (!skippedByCondition(entry, bindings) && ![...enclosing(node, bindings)].some((owner) => owner.skipped)) tests.set(entry.callback, node.callee);
      }
      const name = bindings.path(node.callee);
      const custom = names.size > 0 && names.has(customName(node.callee) ?? '');
      const skip = (name === 'test.skip' || name === 'test.fixme') && unconditional(node);
      const direct = custom || skip || isExpect(name) || name === 'agent.assert';
      const helper = direct ? undefined : localHelper(node.callee, bindings);
      if (!direct && !helper) return;
      for (const parent of ancestors(node)) {
        if (!isCallback(parent)) continue;
        if (!tests.has(parent) && parent.type !== 'FunctionDeclaration' && parent.parent.type !== 'VariableDeclarator') continue;
        if (helper) {
          const owners = callers.get(helper) ?? new Set<Callback>();
          owners.add(parent);
          callers.set(helper, owners);
        } else {
          asserting.add(parent);
        }
        break;
      }
    },
    'Program:exit'() {
      for (const fn of asserting) {
        for (const owner of callers.get(fn) ?? []) asserting.add(owner);
      }
      for (const [fn, node] of tests) {
        if (!asserting.has(fn)) context.report({ node, message: 'Add an expect or agent.assert check to this test.' });
      }
    },
  };
}, { schema: [{ type: 'object', properties: { assertFunctionNames: { type: 'array', items: { type: 'string' } } }, additionalProperties: false }] });

export const noStandaloneExpect = rule('Keep assertions out of collection code.', (context, bindings) => ({
  CallExpression(node) {
    if (!isExpect(bindings.path(node.callee))) return;
    for (const parent of ancestors(node)) {
      if (!isCallback(parent)) continue;
      if (parent.parent.type !== 'CallExpression' || !registration(parent.parent, bindings)?.group) return;
      break;
    }
    context.report({ node, message: 'Move this assertion into a test, hook, fixture or helper function.' });
  },
}));

function conditional(node: Node, bindings: Bindings): boolean {
  const [owner] = enclosing(node, bindings);
  return !!owner && !owner.group && inBranch(node, owner.callback);
}

export const noConditionalExpect = rule('Run assertions on every test path.', (context, bindings) => ({
  CallExpression(node) {
    const name = bindings.path(node.callee);
    if ((isExpect(name) || name === 'agent.assert') && conditional(node, bindings)) {
      context.report({ node, message: 'Move this assertion outside the conditional or split the cases into tests.' });
    }
  },
}));
