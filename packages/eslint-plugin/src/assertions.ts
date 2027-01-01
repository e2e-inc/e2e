import { ancestors, config, isCallback, key, rule, unwrap, type Bindings, type Callback, type Node } from './ast.ts';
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

function isAssertionCall(node: Node, bindings: Bindings): boolean {
  if (node.type !== 'CallExpression') return false;
  const name = bindings.path(node.callee);
  return isExpect(name) || name === 'agent.assert';
}

function mayExitSilently(raw: Node | null | undefined, inLoop: boolean): boolean {
  const node = unwrap(raw);
  if (!node) return false;
  switch (node.type) {
    case 'ReturnStatement':
      return true;
    case 'BreakStatement':
    case 'ContinueStatement':
      return !inLoop;
    case 'BlockStatement':
      return node.body.some((stmt) => mayExitSilently(stmt, inLoop));
    case 'IfStatement':
      return mayExitSilently(node.consequent, inLoop) || mayExitSilently(node.alternate, inLoop);
    case 'SwitchStatement':
      return node.cases.some((entry) => entry.consequent.some((stmt) => mayExitSilently(stmt, true)));
    case 'TryStatement':
      return (
        mayExitSilently(node.block, inLoop) ||
        mayExitSilently(node.handler?.body, inLoop) ||
        mayExitSilently(node.finalizer, inLoop)
      );
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement':
      return mayExitSilently(node.body, true);
    case 'LabeledStatement':
      return mayExitSilently(node.body, inLoop);
    default:
      return false;
  }
}

function hasGuaranteedAssertion(raw: Node | null | undefined, bindings: Bindings, depth = 0): boolean {
  const node = unwrap(raw);
  if (!node || depth > 32) return false;
  const next = (child: Node | null | undefined) => hasGuaranteedAssertion(child, bindings, depth + 1);
  switch (node.type) {
    case 'CallExpression': {
      if (isAssertionCall(node, bindings)) return true;
      if (bindings.path(node.callee) === 'test.step') {
        const step = unwrap(node.arguments.at(-1));
        if (isCallback(step) && step.body && next(step.body)) return true;
      }
      return next(node.callee) || node.arguments.some(next);
    }
    case 'MemberExpression':
      return next(node.object);
    case 'BlockStatement':
      for (const stmt of node.body) {
        if (next(stmt)) return true;
        if (mayExitSilently(stmt, false)) return false;
      }
      return false;
    case 'ExpressionStatement':
      return next(node.expression);
    case 'ReturnStatement':
    case 'AwaitExpression':
    case 'UnaryExpression':
      return next(node.argument);
    case 'SequenceExpression':
      return node.expressions.some(next);
    case 'ArrayExpression':
      return node.elements.some((item) => item !== null && item.type !== 'SpreadElement' && next(item));
    case 'IfStatement':
      return Boolean(node.alternate) && next(node.consequent) && next(node.alternate);
    case 'ConditionalExpression':
      return next(node.consequent) && next(node.alternate);
    case 'LogicalExpression':
      return next(node.left);
    case 'TryStatement':
      return next(node.block) || next(node.finalizer);
    case 'DoWhileStatement':
    case 'LabeledStatement':
      return next(node.body);
    case 'VariableDeclaration':
      return node.declarations.some((decl) => next(decl.init));
    case 'AssignmentExpression':
      return next(node.right);
    default:
      return false;
  }
}

function conditional(node: Node, bindings: Bindings): boolean {
  const [owner] = enclosing(node, bindings);
  if (!owner || owner.group) return false;
  let child = node;
  for (const parent of ancestors(node)) {
    if (parent === owner.callback) return false;
    if (parent.type === 'LogicalExpression' && parent.right === child) return true;
    if (parent.type === 'SwitchCase' && parent.test !== child) return true;
    if ((parent.type === 'IfStatement' || parent.type === 'ConditionalExpression') && parent.test !== child) {
      if (!hasGuaranteedAssertion(parent, bindings)) return true;
    }
    child = parent;
  }
  return false;
}

export const noConditionalExpect = rule('Run assertions on every test path.', (context, bindings) => ({
  CallExpression(node) {
    if (isAssertionCall(node, bindings) && conditional(node, bindings)) {
      context.report({ node, message: 'Move this assertion outside the conditional or split the cases into tests.' });
    }
  },
}));
