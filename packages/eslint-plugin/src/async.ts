import { ancestors, isAgent, isCallback, key, option, paramTypeName, rule, unwrap, type Bindings, type Call, type Node } from './ast.ts';
import { isExpect } from './assertions.ts';

const matchers = new Set([
  'toBeVisible', 'toBeHidden', 'toBeInViewport', 'toBeAttached', 'toBeEnabled', 'toBeDisabled',
  'toBeEditable', 'toBeChecked', 'toBeSelected', 'toBeExpanded', 'toBeFocused', 'toBeEmpty',
  'toHaveText', 'toContainText', 'toHaveValue', 'toHaveAttribute', 'toHaveClass', 'toHaveCount',
  'toHaveAccessibleName', 'toHaveRole', 'toHaveScreenshot', 'toHaveURL', 'toHaveTitle', 'toPass',
  'toPassVideoReview',
]);
const actions = new Set([
  'navigate', 'back', 'tapAt', 'doubleTapAt', 'swipe', 'scrollUntilVisible', 'scrollTo', 'tree', 'debug',
  'screenshot', 'startRecording', 'stopRecording', 'title', 'isClosed', 'isActive', 'activate', 'close',
  'url', 'waitForURL', 'reload', 'forward', 'evaluate', 'tap', 'click', 'doubleTap', 'dblclick', 'secondaryTap',
  'longPress', 'fill', 'pressSequentially', 'clear', 'press', 'check', 'uncheck', 'selectOption', 'focus', 'blur',
  'hover', 'setInputFiles', 'dragTo', 'scrollIntoView', 'textContent', 'inputValue', 'getAttribute', 'isVisible',
  'isHidden', 'isEnabled', 'isDisabled', 'isChecked', 'boundingBox', 'count', 'all', 'allTextContents', 'waitFor',
]);
const asyncCalls = new Set([
  'test.step', 'app.open', 'app.close', 'session.save', 'app.logs.snapshot', 'app.errors.snapshot',
  'request.fetch', 'request.get', 'request.post', 'request.put', 'request.patch', 'request.delete', 'request.head',
  'screen.pause', 'screen.logs.snapshot', 'screen.errors.snapshot', 'screen.keyboard.type', 'screen.keyboard.press',
  'screen.keyboard.dismiss', 'screen.keyboard.down', 'screen.keyboard.up', 'screen.keyboard.insertText',
  'screen.mouse.move', 'screen.mouse.wheel', 'screen.mouse.down', 'screen.mouse.up',
  'screen.webMcp.listTools', 'screen.webMcp.callTool',
]);
const factories = new Set([
  'getByRole', 'getByText', 'getByLabel', 'getByTestId', 'getByPlaceholder', 'getByDisplayValue',
  'locator', 'frameLocator', 'filter', 'first', 'last', 'nth', 'and', 'or', 'within',
]);

function locator(value: Node, bindings: Bindings, depth = 0): boolean {
  const node = unwrap(value);
  if (!node || depth > 12) return false;
  if (node.type === 'AwaitExpression') return locator(node.argument, bindings, depth + 1);
  if (node.type === 'CallExpression') {
    if (node.callee.type === 'MemberExpression') {
      const method = key(node.callee) ?? '';
      return factories.has(method) && locator(node.callee.object, bindings, depth + 1);
    }
    const bound = bindings.path(node.callee);
    return !!bound?.startsWith('screen.') && factories.has(bound.slice('screen.'.length));
  }
  if (bindings.path(node) === 'screen') return true;
  if (node.type !== 'Identifier') return false;
  if (paramTypeName(node, bindings) === 'Locator') return true;
  const init = bindings.init(node);
  return !!init && locator(init, bindings, depth + 1);
}

function assertion(call: Call, bindings: Bindings) {
  const callee = unwrap(call.callee);
  if (callee?.type !== 'MemberExpression') return undefined;
  let base = unwrap(callee.object);
  let promise = false;
  let negated = false;
  while (base?.type === 'MemberExpression') {
    const modifier = key(base);
    if (modifier === 'resolves' || modifier === 'rejects') promise = true;
    else if (modifier === 'not') negated = !negated;
    else return undefined;
    base = unwrap(base.object);
  }
  if (base?.type !== 'CallExpression') return undefined;
  const name = bindings.path(base.callee);
  if (!isExpect(name)) return undefined;
  const poll = name === 'expect.poll';
  const pollOptions = poll ? bindings.staticValue(base.arguments[1]) : undefined;
  return {
    async: promise || poll,
    poll,
    pollOptions,
    promise,
    negated,
    matcher: key(callee),
    actual: unwrap(base.arguments[0]),
  };
}

function asynchronous(call: Call, bindings: Bindings): boolean {
  const name = bindings.path(call.callee);
  if (isAgent(name) || asyncCalls.has(name ?? '')) return true;
  const callee = unwrap(call.callee);
  if (callee?.type !== 'MemberExpression') return false;
  const method = key(callee);
  if (method && actions.has(method)) return locator(callee.object, bindings);
  const check = assertion(call, bindings);
  return !!check && (check.async || matchers.has(method ?? ''));
}

export const noScreenPause = rule('Keep interactive pauses out of CI.', (context, bindings) => ({
  CallExpression(node) {
    const callee = unwrap(node.callee);
    if (callee?.type !== 'MemberExpression' || key(callee) !== 'pause' || bindings.path(callee.object) !== 'screen') return;
    context.report({ node, message: 'Remove screen.pause() before committing; it fails in CI with PAUSE_UNAVAILABLE.' });
  },
}));

function canAwait(node: Node): boolean {
  for (const parent of ancestors(node)) {
    if (isCallback(parent)) return parent.async;
    if (parent.type === 'StaticBlock') return false;
    if (parent.type === 'Program') return parent.sourceType === 'module';
  }
  return false;
}

export const missingAwait = rule('Wait for asynchronous e2e operations.', (context, bindings) => ({
  ExpressionStatement(node) {
    const call = unwrap(node.expression);
    if (!call || call.type !== 'CallExpression' || !asynchronous(call, bindings)) return;
    context.report({
      node: call,
      message: 'Await or return this e2e promise so the test waits for it and catches failures.',
      suggest: canAwait(node) ? [{
        desc: 'Await this operation.',
        fix: (fixer) => fixer.insertTextBefore(node, 'await '),
      }] : [],
    });
  },
}), { hasSuggestions: true });

export const noAwaitLocator = rule('Use lazy locators without await.', (context, bindings) => ({
  AwaitExpression(node) {
    const call = unwrap(node.argument);
    if (call?.type !== 'CallExpression' || !locator(call, bindings)) return;
    context.report({
      node,
      message: 'This locator is lazy. Await its action or assertion instead.',
      fix(fixer) {
        const start = node.range[0];
        const end = node.argument.range[0];
        if (context.sourceCode.text.slice(start, end).trim() !== 'await') return null;
        return fixer.removeRange([start, end]);
      },
    });
  },
}), { fixable: 'code' });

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

function asymmetricMatcher(node: Node | undefined, bindings: Bindings): string | undefined {
  if (node?.type !== 'CallExpression') return undefined;
  const path = bindings.path(node.callee);
  return path?.startsWith('expect.') ? path : undefined;
}

function retryMatcher(
  read: string,
  matcher: string,
  expected: Node | undefined,
  negated: boolean,
  bindings: Bindings,
): string | undefined {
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
  const asymmetric = asymmetricMatcher(expected, bindings);
  if (asymmetric) {
    if (equality && read === 'textContent' && asymmetric === 'expect.stringContaining') {
      return negated ? 'not.toContainText' : 'toContainText';
    }
    return undefined;
  }
  const valueMatcher = read === 'textContent' && matcher === 'toContain' ? 'toContainText' : undefined;
  const retry = equality ? values.get(read) : valueMatcher;
  if (retry) return negated ? 'not.' + retry : retry;
  return undefined;
}

function polledBody(fn: Node | undefined): Node | undefined {
  if (!fn || (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') || !fn.body) return undefined;
  if (fn.body.type !== 'BlockStatement') return unwrap(fn.body);
  if (fn.body.body.length !== 1) return undefined;
  const only = fn.body.body[0];
  return only?.type === 'ReturnStatement' ? unwrap(only.argument) : undefined;
}

function polledCall(fn: Node | undefined): Call | undefined {
  const body = polledBody(fn);
  const expr = body?.type === 'AwaitExpression' ? unwrap(body.argument) : body;
  return expr?.type === 'CallExpression' ? expr : undefined;
}

function inspectedCall(check: NonNullable<ReturnType<typeof assertion>>): Call | undefined {
  if (check.poll) return polledCall(check.actual);
  if (check.actual?.type !== 'AwaitExpression') return undefined;
  const inner = unwrap(check.actual.argument);
  return inner?.type === 'CallExpression' ? inner : undefined;
}

export const preferWebFirstAssertions = rule('Use retrying locator assertions instead of checking a single read.', (context, bindings) => ({
  CallExpression(node) {
    const check = assertion(node, bindings);
    if (!check?.matcher || check.promise) return;
    if (check.poll && (option(check.pollOptions, 'intervals', bindings) || option(check.pollOptions, 'interval', bindings))) return;
    const read = inspectedCall(check);
    if (!read) return;
    const method = key(read.callee);
    if (!method) return;
    if ((check.poll || method === 'count') && (read.callee.type !== 'MemberExpression' || !locator(read.callee.object, bindings))) return;
    const matcher = retryMatcher(method, check.matcher, unwrap(node.arguments[0]), check.negated, bindings);
    if (!matcher) return;
    const message = check.poll
      ? `Use await expect(locator).${matcher}(...) directly instead of polling ${method}() with expect.poll.`
      : `Use await expect(locator).${matcher}(...) so the assertion retries instead of reading ${method}() once.`;
    context.report({ node, message });
  },
}));
