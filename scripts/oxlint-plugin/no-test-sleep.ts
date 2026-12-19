import { defineRule, type ESTree } from '@oxlint/plugins';

type Callback = ESTree.Function | ESTree.ArrowFunctionExpression;

const TIMERS_PROMISES = new Set(['node:timers/promises', 'timers/promises']);

/** Local names bound by `node:timers/promises` imports in the current file. */
interface TimerImports {
  setTimeout: Set<string>;
  scheduler: Set<string>;
  namespace: Set<string>;
}

function isCallback(node: ESTree.Node | undefined): node is Callback {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function propertyName(node: ESTree.Node): string | undefined {
  if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return undefined;
  return node.property.name;
}

/** `setTimeout`, `globalThis.setTimeout`, or `window.setTimeout`. */
function isSetTimeout(callee: ESTree.Node): boolean {
  if (callee.type === 'Identifier') return callee.name === 'setTimeout';
  return (
    propertyName(callee) === 'setTimeout' &&
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'globalThis' || callee.object.name === 'window')
  );
}

/** The timer call under parentheses, `void`, `timer = ...`, and a trailing `.unref()`. */
function unwrapTimer(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  while (true) {
    if (current.type === 'ParenthesizedExpression') current = current.expression;
    else if (current.type === 'AssignmentExpression') current = current.right;
    else if (current.type === 'UnaryExpression' && current.operator === 'void') current = current.argument;
    else if (current.type === 'CallExpression' && propertyName(current.callee) === 'unref' && current.callee.type === 'MemberExpression') {
      current = current.callee.object;
    } else return current;
  }
}

/** The expressions a callback runs at its top level: expression statements, declarator initializers, and returns. */
function topLevelExpressions(fn: Callback): ESTree.Expression[] {
  const body = fn.body;
  if (body === null) return [];
  if (body.type !== 'BlockStatement') return [body];
  return body.body.flatMap((statement): ESTree.Expression[] => {
    if (statement.type === 'ExpressionStatement') return [statement.expression];
    if (statement.type === 'ReturnStatement') return statement.argument ? [statement.argument] : [];
    if (statement.type === 'VariableDeclaration') return statement.declarations.flatMap((declarator) => (declarator.init ? [declarator.init] : []));
    return [];
  });
}

function isCallOf(expression: ESTree.Expression, name: string): boolean {
  return expression.type === 'CallExpression' && expression.callee.type === 'Identifier' && expression.callee.name === name;
}

/** True when the timer callback is `resolve` itself or a function that calls it. */
function resolvesWith(handler: ESTree.Node | undefined, resolve: string): boolean {
  if (handler?.type === 'Identifier') return handler.name === resolve;
  return isCallback(handler) && topLevelExpressions(handler).some((expression) => isCallOf(expression, resolve));
}

/** A missing or literal `0` delay only yields to the next macrotask; it does not wait on the clock. */
function isZeroDelay(delay: ESTree.Node | undefined): boolean {
  return delay === undefined || (delay.type === 'Literal' && delay.value === 0);
}

/** Counts identifier references to `name` under `node`, skipping non-computed member and key names. */
function countReferences(node: unknown, name: string): number {
  if (Array.isArray(node)) return node.reduce((sum: number, child) => sum + countReferences(child, name), 0);
  if (typeof node !== 'object' || node === null || !('type' in node)) return 0;
  const ast = node as ESTree.Node;
  if (ast.type === 'Identifier') return ast.name === name ? 1 : 0;
  let count = 0;
  for (const [key, child] of Object.entries(ast)) {
    if (key === 'parent') continue;
    if (key === 'property' && ast.type === 'MemberExpression' && !ast.computed) continue;
    if (key === 'key' && ast.type === 'Property' && !ast.computed) continue;
    count += countReferences(child, name);
  }
  return count;
}

/**
 * A promise executor that only resolves from non-zero `setTimeout` calls. When
 * `resolve` is also used elsewhere (an event listener, a callback), the timer
 * is a cap on a real wait, not a sleep.
 */
function isSleepExecutor(executor: Callback): boolean {
  const resolve = executor.params[0];
  if (resolve?.type !== 'Identifier') return false;
  const timers = topLevelExpressions(executor)
    .map(unwrapTimer)
    .filter(
      (timer): timer is ESTree.CallExpression =>
        timer.type === 'CallExpression' &&
        isSetTimeout(timer.callee) &&
        resolvesWith(timer.arguments[0], resolve.name) &&
        !isZeroDelay(timer.arguments[1]),
    );
  if (timers.length === 0) return false;
  const inTimers = timers.reduce((sum, timer) => sum + countReferences(timer, resolve.name), 0);
  return countReferences(executor.body, resolve.name) === inTimers;
}

function collectTimerImports(program: ESTree.Program): TimerImports {
  const imports: TimerImports = { setTimeout: new Set(), scheduler: new Set(), namespace: new Set() };
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || !TIMERS_PROMISES.has(String(statement.source.value))) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== 'ImportSpecifier') {
        imports.namespace.add(specifier.local.name);
        continue;
      }
      const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : String(specifier.imported.value);
      if (imported === 'setTimeout') imports.setTimeout.add(specifier.local.name);
      else if (imported === 'scheduler') imports.scheduler.add(specifier.local.name);
    }
  }
  return imports;
}

/** `scheduler` or `timers.scheduler` bound to `node:timers/promises`. */
function isScheduler(node: ESTree.Node, imports: TimerImports): boolean {
  if (node.type === 'Identifier') return imports.scheduler.has(node.name);
  return (
    propertyName(node) === 'scheduler' &&
    node.type === 'MemberExpression' &&
    node.object.type === 'Identifier' &&
    imports.namespace.has(node.object.name)
  );
}

/** `sleep(ms)`, `timers.setTimeout(ms)`, or `scheduler.wait(ms)` from `node:timers/promises`. */
function isPromiseTimer(callee: ESTree.Node, imports: TimerImports): boolean {
  if (callee.type === 'Identifier') return imports.setTimeout.has(callee.name);
  if (callee.type !== 'MemberExpression') return false;
  const name = propertyName(callee);
  if (name === 'wait') return isScheduler(callee.object, imports);
  return name === 'setTimeout' && callee.object.type === 'Identifier' && imports.namespace.has(callee.object.name);
}

/**
 * Bans real-time sleeps in tests: a promise whose executor only resolves from a
 * `setTimeout` with a non-zero delay, or a non-zero `node:timers/promises`
 * sleep. Sleeping and hoping the async work finished is the main source of CI
 * flakes under load.
 */
export const noTestSleep = defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Disallow wall-clock sleeps as synchronization in tests.' },
    messages: {
      sleep:
        'Do not sleep in tests. Wait on the event or condition with `vi.waitFor`, `expect.poll`, or a promise the code resolves, or use `vi.useFakeTimers()`. For a deliberate negative wait, a timer-contract test, a fake-timer-driven delay, or a fake modeling a slow dependency, add `// oxlint-disable-next-line e2e/no-test-sleep -- <reason>`.',
    },
  },
  createOnce(context) {
    let imports: TimerImports = { setTimeout: new Set(), scheduler: new Set(), namespace: new Set() };
    return {
      Program(node) {
        imports = collectTimerImports(node);
      },
      CallExpression(node) {
        if (isPromiseTimer(node.callee, imports) && !isZeroDelay(node.arguments[0])) {
          context.report({ node, messageId: 'sleep' });
        }
      },
      NewExpression(node) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'Promise') return;
        const executor = node.arguments[0];
        if (isCallback(executor) && isSleepExecutor(executor)) context.report({ node, messageId: 'sleep' });
      },
    };
  },
});
