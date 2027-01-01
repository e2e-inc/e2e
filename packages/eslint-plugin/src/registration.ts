import { ancestors, enabled, isCallback, literal, option, unwrap, type Bindings, type Callback, type Call, type Node } from './ast.ts';

const tests = new Set([
  'test', 'test.only', 'test.skip', 'test.fixme', 'test.fail', 'test.todo', 'test.setup',
  'test.each()', 'test.for()', 'test.skipIf()', 'test.runIf()',
]);
const groups = new Set(['describe', 'describe.only', 'describe.skip', 'describe.fail']);
const hooks = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);

export function hook(name: string | undefined): string | undefined {
  const short = name?.replace(/^test\./u, '');
  if (short && hooks.has(short)) return short;
  return undefined;
}

export interface Registration {
  node: Call;
  name: string;
  group: boolean;
  callback: Callback | undefined;
  options: Node | undefined;
  skipped: boolean;
  title: Node | undefined;
}

export function registration(node: Call, bindings: Bindings): Registration | undefined {
  const name = bindings.path(node.callee);
  if (!name) return undefined;
  const group = groups.has(name);
  if (!group && !tests.has(name)) return undefined;
  const last = unwrap(node.arguments.at(-1));
  const callback = isCallback(last) ? last : undefined;
  const overloaded = name === 'test.skip' || name === 'test.fixme' || name === 'test.fail';
  if (overloaded && !callback) {
    if (node.arguments.length < 2 || literal(node.arguments[0]) === undefined || literal(last) !== undefined) return undefined;
  }
  const options = node.arguments.length > 2 ? bindings.staticValue(node.arguments[1]) : undefined;
  const skipped = name === 'test.skip' || name === 'test.fixme' || name === 'describe.skip' || enabled(option(options, 'skip', bindings));
  return { node, name, group, callback, options, skipped, title: node.arguments[0] };
}

export function* enclosing(node: Node, bindings: Bindings): Generator<Registration, void> {
  for (const parent of ancestors(node)) {
    if (!isCallback(parent) || parent.parent.type !== 'CallExpression') continue;
    const entry = registration(parent.parent, bindings);
    if (entry?.callback === parent) yield entry;
  }
}

export function tableRows(node: Call, bindings: Bindings): Node | undefined {
  const factory = bindings.staticValue(node.callee);
  if (factory?.type === 'CallExpression') return bindings.staticValue(factory.arguments[0]);
  return undefined;
}

export function skippedByCondition(entry: Registration, bindings: Bindings): boolean {
  const factory = bindings.staticValue(entry.node.callee);
  if (factory?.type !== 'CallExpression') return false;
  const condition = unwrap(factory.arguments[0]);
  if (condition?.type !== 'Literal') return false;
  if (entry.name === 'test.skipIf()') return Boolean(condition.value);
  return entry.name === 'test.runIf()' && !condition.value;
}

export function unconditional(node: Call): boolean {
  const condition = unwrap(node.arguments[0]);
  if (!condition) return true;
  if (node.arguments.length === 1 && condition.type === 'Identifier' && condition.name === 'undefined') return true;
  const reason = literal(condition);
  if (reason !== undefined) return node.arguments.length === 1 || reason !== '';
  return condition.type === 'Literal' && Boolean(condition.value);
}
