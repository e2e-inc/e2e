import type { Context } from '@oxlint/plugins';
import { isAgent, key, literal, option, rule, unwrap, type Bindings, type Call, type Node } from './ast.ts';
import { registration } from './registration.ts';

export const noAgentInterpolation = rule('Keep agent instructions static.', (context, bindings) => ({
  CallExpression(node) {
    if (!isAgent(bindings.path(node.callee))) return;
    const arg = node.arguments[0];
    const instruction = bindings.staticValue(arg);
    const template = instruction?.type === 'TemplateLiteral' && instruction.expressions.length > 0;
    const concat = instruction?.type === 'BinaryExpression' && instruction.operator === '+' && literal(instruction) === undefined;
    if (arg && (template || concat)) {
      context.report({ node: arg, message: 'Keep the instruction static. Pass changing values through {name} and params where supported.' });
    }
  },
}));

function staticKeys(value: Node | undefined): Set<string> | undefined {
  if (!value) return new Set();
  if (value.type !== 'ObjectExpression') return undefined;
  const keys = value.properties.map(key);
  if (keys.every((name) => name !== undefined)) return new Set(keys);
  return undefined;
}

function fromCall(node: Node, bindings: Bindings, name: string): boolean {
  const value = unwrap(node);
  if (!value) return false;
  const init = value.type === 'Identifier' ? bindings.init(value) : value;
  return init?.type === 'CallExpression' && bindings.path(init.callee) === name;
}

function* dataValues(value: Node | undefined, bindings: Bindings, seen = new Set<Node>()): Generator<Node> {
  const node = unwrap(value);
  if (!node || seen.has(node)) return;
  seen.add(node);
  yield node;
  if (node.type === 'Identifier') {
    yield* dataValues(bindings.init(node), bindings, seen);
  } else if (node.type === 'ArrayExpression') {
    for (const item of node.elements) yield* dataValues(item ?? undefined, bindings, seen);
  } else if (node.type === 'ObjectExpression') {
    for (const prop of node.properties) {
      yield* dataValues(prop.type === 'Property' ? prop.value : prop.argument, bindings, seen);
    }
  } else if (node.type === 'SpreadElement') {
    yield* dataValues(node.argument, bindings, seen);
  }
}

const generators = new Set(['Date.now', 'Math.random', 'crypto.randomUUID', 'crypto.randomBytes']);

function perRun(value: Node, bindings: Bindings, depth = 0): boolean {
  const node = bindings.staticValue(value);
  if (!node || depth > 12) return false;
  const dynamic = (part: Node) => perRun(part, bindings, depth + 1);
  if (node.type === 'NewExpression') return bindings.path(node.callee) === 'Date' && !node.arguments.length;
  if (node.type === 'TemplateLiteral') return node.expressions.some(dynamic);
  if (node.type === 'BinaryExpression' && node.operator === '+') return dynamic(node.left) || dynamic(node.right);
  if (node.type !== 'CallExpression') return false;
  const name = bindings.path(node.callee);
  if (name === 'String') return node.arguments.some(dynamic);
  if (generators.has(name ?? '')) return true;
  return node.callee.type === 'MemberExpression' && dynamic(node.callee.object);
}

function checkReplayParams(context: Context, bindings: Bindings, node: Call, params: Node | undefined): void {
  for (const value of dataValues(params, bindings)) {
    if (value.type === 'ObjectExpression') {
      for (const prop of value.properties) {
        if (prop.type === 'Property' && perRun(prop.value, bindings)) {
          context.report({ node: prop.value, message: 'Wrap this per-run value as a string in unique() so agent.act can reuse the replay cache.' });
        }
      }
    } else if (value.type === 'ArrayExpression') {
      for (const item of value.elements) {
        if (item && item.type !== 'SpreadElement' && perRun(item, bindings)) {
          context.report({ node: item, message: 'Wrap this per-run value as a string in unique() so agent.act can reuse the replay cache.' });
        }
      }
    }
    if (value.type !== 'MemberExpression' || key(value) !== 'value' || !fromCall(value.object, bindings, 'unique')) continue;
    context.report({
      node: value,
      message: 'Pass the unique value directly. Reading .value loses the replay cache slot.',
      suggest: [{
        desc: 'Pass the unique value directly to preserve the replay cache slot.',
        fix(fixer) {
          if (value.parent.type !== 'Property' || value.parent.parent !== option(node.arguments[1], 'params', bindings)) return null;
          if (bindings.staticValue(value.object)?.type !== 'CallExpression') return null;
          const suffix: [number, number] = [value.object.range[1], value.range[1]];
          if (context.sourceCode.text.slice(...suffix).trim() !== '.value') return null;
          return fixer.removeRange(suffix);
        },
      }],
    });
  }
}

export const validAgentParams = rule('Supply referenced agent params and preserve unique values.', (context, bindings) => ({
  CallExpression(node) {
    const method = bindings.path(node.callee);
    if (method === 'agent.extract' || (method !== 'unique' && !isAgent(method))) return;
    const instruction = node.arguments[0];
    const text = literal(bindings.staticValue(instruction));
    if (method === 'unique') {
      if (instruction && text?.trim() === '') {
        context.report({ node: instruction, message: 'Pass a non-blank string to unique().' });
      } else if (instruction && text?.includes('{{param:')) {
        context.report({ node: instruction, message: 'Remove the reserved placeholder "{{param:" from this unique() value.' });
      }
      return;
    }
    const options = bindings.staticValue(node.arguments[1]);
    const params = bindings.staticValue(option(options, 'params', bindings));
    if (method === 'agent.act') checkReplayParams(context, bindings, node, params);
    if (!instruction || !text || (!params && !staticKeys(options))) return;
    const names = staticKeys(params);
    if (!names) return;
    const missing = new Set<string>();
    for (const [, name] of text.matchAll(/\{([a-zA-Z_$][\w$]*)\}/gu)) {
      if (name && !names.has(name)) missing.add(name);
    }
    if (missing.size) context.report({ node: instruction, message: `Supply the missing agent params: ${[...missing].join(', ')}.` });
  },
}), { hasSuggestions: true });

function hasSecret(value: Node, bindings: Bindings): boolean {
  for (const node of dataValues(value, bindings)) {
    if (fromCall(node, bindings, 'secrets.get')) return true;
    if (node.type === 'MemberExpression' && key(node) === 'password' && fromCall(node.object, bindings, 'credentials.user')) return true;
    if (node.type !== 'Identifier') continue;
    const def = bindings.variable(node)?.defs[0];
    if (def?.node.type !== 'VariableDeclarator' || !def.node.init) continue;
    if (key(def.name.parent) === 'password' && fromCall(def.node.init, bindings, 'credentials.user')) return true;
  }
  return false;
}

export const noSecretLeak = rule('Keep secrets out of logs, serialized data and test metadata.', (context, bindings) => {
  function check(node: Node) {
    if (hasSecret(node, bindings)) {
      context.report({ node, message: 'Keep secrets out of logs, strings and tags. Pass them directly to a supported fill or agent param.' });
    }
  }
  return {
    CallExpression(node) {
      const path = bindings.path(node.callee);
      if (path === 'JSON.stringify' || path?.startsWith('console.')) {
        node.arguments.forEach(check);
        return;
      }
      const tags = option(registration(node, bindings)?.options, 'tags', bindings);
      if (tags) check(tags);
    },
    BinaryExpression(node) {
      if (node.operator !== '+') return;
      check(node.left);
      check(node.right);
    },
    TemplateLiteral(node) {
      node.expressions.forEach(check);
    },
  };
});
