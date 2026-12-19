import { defineRule, type ESTree } from '@oxlint/plugins';

type Callback = ESTree.Function | ESTree.ArrowFunctionExpression;

function isCallback(node: ESTree.Node | undefined): node is Callback {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

/** `setTimeout`, `globalThis.setTimeout`, or `window.setTimeout`. */
function isSetTimeout(callee: ESTree.Node): boolean {
  if (callee.type === 'Identifier') return callee.name === 'setTimeout';
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'globalThis' || callee.object.name === 'window') &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'setTimeout'
  );
}

/** The timer call under parentheses, `timer = ...`, and a trailing `.unref()`. */
function unwrapTimer(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  while (true) {
    if (current.type === 'ParenthesizedExpression') current = current.expression;
    else if (current.type === 'AssignmentExpression') current = current.right;
    else if (
      current.type === 'CallExpression' &&
      current.callee.type === 'MemberExpression' &&
      !current.callee.computed &&
      current.callee.property.type === 'Identifier' &&
      current.callee.property.name === 'unref'
    ) {
      current = current.callee.object;
    } else return current;
  }
}

/** The expressions a callback runs at its top level: an expression body or its expression statements. */
function topLevelExpressions(fn: Callback): ESTree.Expression[] {
  const body = fn.body;
  if (body === null) return [];
  if (body.type !== 'BlockStatement') return [body];
  return body.body.flatMap((statement) => (statement.type === 'ExpressionStatement' ? [statement.expression] : []));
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

/**
 * Bans real-time sleeps in tests: a promise whose executor resolves from a
 * `setTimeout` with a non-zero delay. Sleeping and hoping the async work
 * finished is the main source of CI flakes under load.
 */
export const noTestSleep = defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Disallow wall-clock sleeps as synchronization in tests.' },
    messages: {
      sleep:
        'Do not sleep in tests. Wait on the event or condition (`vi.waitFor`, `expect.poll`, a promise the code resolves), or use `vi.useFakeTimers()`. For a deliberate negative wait or a timer-contract test, add `// oxlint-disable-next-line e2e/no-test-sleep -- <reason>`.',
    },
  },
  createOnce(context) {
    return {
      NewExpression(node) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'Promise') return;
        const executor = node.arguments[0];
        if (!isCallback(executor)) return;
        const resolve = executor.params[0];
        if (resolve?.type !== 'Identifier') return;
        const sleeps = topLevelExpressions(executor).some((expression) => {
          const timer = unwrapTimer(expression);
          return (
            timer.type === 'CallExpression' &&
            isSetTimeout(timer.callee) &&
            resolvesWith(timer.arguments[0], resolve.name) &&
            !isZeroDelay(timer.arguments[1])
          );
        });
        if (sleeps) context.report({ node, messageId: 'sleep' });
      },
    };
  },
});
