import type { ESTree, SourceCode, Variable } from '@oxlint/plugins';
import { rule, isCallback, key, type Callback } from './ast.ts';

type TimerImport = 'setTimeout' | 'scheduler' | 'namespace';

const TIMERS_PROMISES = new Set(['node:timers/promises', 'timers/promises']);

type TimerImports = Map<ESTree.Node, TimerImport>;

function isSetTimeout(callee: ESTree.Node): boolean {
  if (callee.type === 'Identifier') return callee.name === 'setTimeout';
  return (
    key(callee) === 'setTimeout' &&
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'globalThis' || callee.object.name === 'window')
  );
}

function unwrapTimer(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  while (true) {
    if (current.type === 'ParenthesizedExpression') {
      current = current.expression;
    } else if (current.type === 'AssignmentExpression') {
      current = current.right;
    } else if (current.type === 'UnaryExpression' && current.operator === 'void') {
      current = current.argument;
    } else if (current.type === 'CallExpression' && key(current.callee) === 'unref' && current.callee.type === 'MemberExpression') {
      current = current.callee.object;
    } else {
      return current;
    }
  }
}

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

function resolvesWith(handler: ESTree.Node | undefined, resolve: Variable): boolean {
  const isResolver = (node: ESTree.Node | undefined) => resolve.references.some(({ identifier }) => identifier === node);
  if (!isCallback(handler)) return isResolver(handler);
  return topLevelExpressions(handler).some((expression) => expression.type === 'CallExpression' && isResolver(expression.callee));
}

function isZeroDelay(delay: ESTree.Node | undefined): boolean {
  if (delay === undefined) return true;
  if (delay.type === 'UnaryExpression' && (delay.operator === '+' || delay.operator === '-')) delay = delay.argument;
  return delay.type === 'Literal' && delay.value === 0;
}

function isSleepExecutor(executor: Callback, sourceCode: SourceCode): boolean {
  const param = executor.params[0];
  if (param?.type !== 'Identifier') return false;
  const resolve = sourceCode.getScope(executor).set.get(param.name);
  if (!resolve) return false;
  const timers = topLevelExpressions(executor)
    .map(unwrapTimer)
    .filter(
      (timer): timer is ESTree.CallExpression =>
        timer.type === 'CallExpression' &&
        isSetTimeout(timer.callee) &&
        resolvesWith(timer.arguments[0], resolve) &&
        !isZeroDelay(timer.arguments[1]),
    );
  if (timers.length === 0) return false;
  return resolve.references.every(({ identifier }) => timers.some((timer) => timer.range[0] <= identifier.range[0] && identifier.range[1] <= timer.range[1]));
}

function collectTimerImports(program: ESTree.Program, sourceCode: SourceCode): TimerImports {
  const imports: TimerImports = new Map();
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || !TIMERS_PROMISES.has(statement.source.value)) continue;
    for (const specifier of statement.specifiers) {
      let kind: TimerImport = 'namespace';
      if (specifier.type === 'ImportSpecifier') {
        const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
        if (imported !== 'setTimeout' && imported !== 'scheduler') continue;
        kind = imported;
      }
      const [binding] = sourceCode.getDeclaredVariables(specifier);
      if (!binding) continue;
      for (const { identifier } of binding.references) imports.set(identifier, kind);
    }
  }
  return imports;
}

function isScheduler(node: ESTree.Node, imports: TimerImports): boolean {
  if (imports.get(node) === 'scheduler') return true;
  return node.type === 'MemberExpression' && key(node) === 'scheduler' && imports.get(node.object) === 'namespace';
}

function isPromiseTimer(callee: ESTree.Node, imports: TimerImports): boolean {
  if (imports.get(callee) === 'setTimeout') return true;
  if (callee.type !== 'MemberExpression') return false;
  const name = key(callee);
  if (name === 'wait') return isScheduler(callee.object, imports);
  return name === 'setTimeout' && imports.get(callee.object) === 'namespace';
}

export const noTestSleep = rule('Wait for observable effects instead of sleeping.', (context) => {
  const imports = collectTimerImports(context.sourceCode.ast, context.sourceCode);
  const message = 'Replace the timer with an event wait, a retrying assertion or expect.poll.';
  return {
    CallExpression(node) {
      if (isPromiseTimer(node.callee, imports) && !isZeroDelay(node.arguments[0])) {
        context.report({ node, message });
      }
    },
    'NewExpression:exit'(node) {
      if (node.callee.type !== 'Identifier' || node.callee.name !== 'Promise') return;
      const executor = node.arguments[0];
      if (isCallback(executor) && isSleepExecutor(executor, context.sourceCode)) context.report({ node, message });
    },
  };
});
