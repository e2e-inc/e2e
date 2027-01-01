import type { ESTree, SourceCode, Variable } from '@oxlint/plugins';
import { key, rule, unwrap, type Callback, type Node } from './ast.ts';

const timerModules = new Set(['node:timers/promises', 'timers/promises']);

function isSetTimeout(callee: Node): boolean {
  if (callee.type === 'Identifier') return callee.name === 'setTimeout';
  return (
    callee.type === 'MemberExpression' &&
    key(callee) === 'setTimeout' &&
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'globalThis' || callee.object.name === 'window')
  );
}

function isZeroDelay(delay: Node | undefined): boolean {
  const value = unwrap(delay);
  if (!value) return true;
  const inner = value.type === 'UnaryExpression' && (value.operator === '+' || value.operator === '-') ? unwrap(value.argument) : value;
  return inner?.type === 'Literal' && inner.value === 0;
}

function expressions(fn: Callback): Node[] {
  if (!fn.body) return [];
  if (fn.body.type !== 'BlockStatement') return [fn.body];
  return fn.body.body.flatMap((stmt): Node[] => {
    if (stmt.type === 'ExpressionStatement') return [stmt.expression];
    if (stmt.type === 'ReturnStatement' && stmt.argument) return [stmt.argument];
    return [];
  });
}

function resolvesWith(handler: Node | undefined, resolve: Variable): boolean {
  const isResolve = (node: Node | undefined) => resolve.references.some(({ identifier }) => identifier === node);
  const value = unwrap(handler);
  if (!value) return false;
  if (value.type !== 'ArrowFunctionExpression' && value.type !== 'FunctionExpression') return isResolve(value);
  return expressions(value).some((expr) => {
    const inner = unwrap(expr);
    return inner?.type === 'CallExpression' && isResolve(inner.callee);
  });
}

function isSleepExecutor(executor: Callback, source: SourceCode): boolean {
  const param = executor.params[0];
  if (param?.type !== 'Identifier') return false;
  const resolve = source.getScope(executor).set.get(param.name);
  if (!resolve) return false;
  const timers = expressions(executor)
    .map(unwrap)
    .filter(
      (expr): expr is ESTree.CallExpression =>
        expr?.type === 'CallExpression' &&
        isSetTimeout(expr.callee) &&
        resolvesWith(expr.arguments[0], resolve) &&
        !isZeroDelay(expr.arguments[1]),
    );
  if (!timers.length) return false;
  return resolve.references.every(({ identifier }) => timers.some((t) => t.range[0] <= identifier.range[0] && identifier.range[1] <= t.range[1]));
}

export const noTestSleep = rule('Disallow wall-clock sleeps as synchronization in tests.', (context) => {
  const imports = new Map<Node, 'setTimeout' | 'scheduler' | 'namespace'>();
  return {
    Program(program) {
      for (const stmt of program.body) {
        if (stmt.type !== 'ImportDeclaration' || !timerModules.has(stmt.source.value)) continue;
        for (const spec of stmt.specifiers) {
          let kind: 'setTimeout' | 'scheduler' | 'namespace' = 'namespace';
          if (spec.type === 'ImportSpecifier') {
            const name = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
            if (name !== 'setTimeout' && name !== 'scheduler') continue;
            kind = name;
          }
          const [binding] = context.sourceCode.getDeclaredVariables(spec);
          for (const { identifier } of binding?.references ?? []) imports.set(identifier, kind);
        }
      }
    },
    NewExpression(node) {
      if (node.callee.type !== 'Identifier' || node.callee.name !== 'Promise') return;
      const executor = unwrap(node.arguments[0]);
      if (executor && (executor.type === 'ArrowFunctionExpression' || executor.type === 'FunctionExpression') && isSleepExecutor(executor, context.sourceCode)) {
        context.report({ node, message: 'Replace the timer with an event wait, a retrying assertion or expect.poll.' });
      }
    },
    CallExpression(node) {
      const callee = unwrap(node.callee);
      if (!callee || isZeroDelay(node.arguments[0])) return;
      const direct = imports.get(callee) === 'setTimeout';
      const method = callee.type === 'MemberExpression' ? key(callee) : undefined;
      const namespaced = callee.type === 'MemberExpression' && method === 'setTimeout' && imports.get(callee.object) === 'namespace';
      const waited =
        callee.type === 'MemberExpression' &&
        method === 'wait' &&
        (imports.get(callee.object) === 'scheduler' ||
          (callee.object.type === 'MemberExpression' && key(callee.object) === 'scheduler' && imports.get(callee.object.object) === 'namespace'));
      if (direct || namespaced || waited) {
        context.report({ node, message: 'Replace the timer with an event wait, a retrying assertion or expect.poll.' });
      }
    },
  };
});
