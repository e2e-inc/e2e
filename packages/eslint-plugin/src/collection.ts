import { ancestors, config, inBranch, isCallback, literal, option, rule, type Bindings, type Call, type Node } from './ast.ts';
import { enclosing, hook, registration, skippedByCondition, tableRows, unconditional, type Registration } from './registration.ts';

export const noFocusedTests = rule('Disallow focused tests and groups.', (context, bindings) => ({
  CallExpression(node) {
    const entry = registration(node, bindings);
    if (!entry) return;
    const only = option(entry.options, 'only');
    if (only?.type === 'Literal' && only.value === true) {
      context.report({ node: only, message: 'Remove only: true to run the full suite.' });
    }
    const callee = node.callee;
    if (entry.name !== 'test.only' && entry.name !== 'describe.only') return;
    context.report({
      node: callee,
      message: 'Remove .only to run the full suite.',
      suggest: callee.type === 'MemberExpression' && context.sourceCode.text.slice(callee.object.range[1], callee.range[1]) === '.only' ? [{
        desc: 'Remove .only.',
        fix: (fixer) => fixer.removeRange([callee.object.range[1], callee.range[1]]),
      }] : [],
    });
  },
}), { hasSuggestions: true });

export const noSkippedTests = rule('Disallow skipped tests and groups.', (context, bindings) => {
  const allowConditional = config(context).allowConditional !== false;
  return {
    CallExpression(node) {
      const name = bindings.path(node.callee);
      const entry = registration(node, bindings);
      if (entry && (entry.skipped || (allowConditional && skippedByCondition(entry)))) {
        context.report({ node: option(entry.options, 'skip') ?? node.callee, message: 'Remove the skip or fixme so this test or group runs.' });
        return;
      }
      const runtime = name === 'test.skip' || name === 'test.fixme';
      const conditional = name === 'test.skipIf' || name === 'test.runIf';
      if (!runtime && !conditional) return;
      if (allowConditional && (conditional || !unconditional(node) || inBranch(node))) return;
      context.report({ node: node.callee, message: 'Remove this skip so the test runs.' });
    },
  };
}, { schema: [{ type: 'object', properties: { allowConditional: { type: 'boolean' } }, additionalProperties: false }] });

export const validTitle = rule('Require a non-blank title of at most 512 UTF-8 bytes without NUL.', (context, bindings) => ({
  CallExpression(node) {
    const title = registration(node, bindings)?.title;
    const text = literal(title)?.normalize('NFC');
    if (!title || text === undefined) return;
    if (!text.trim() || text.includes('\0') || Buffer.byteLength(text) > 512) {
      context.report({ node: title, message: 'Use a non-blank title without NUL and at most 512 UTF-8 bytes after NFC normalization.' });
    }
  },
}));

interface Scope {
  platforms: string[] | undefined;
  targets: string[] | undefined;
}

function filter(entries: Registration[], field: string): string[] | undefined {
  for (const entry of entries) {
    const list = option(entry.options, field);
    if (!list) continue;
    if (list.type !== 'ArrayExpression' || !list.elements.length) return undefined;
    const values = list.elements.map(literal);
    if (values.every((value) => value !== undefined)) return values;
    return undefined;
  }
  return undefined;
}

function overlaps(a: string[] | undefined, b: string[] | undefined): boolean {
  return !a || !b || a.some((item) => b.includes(item));
}

export const noDuplicateTitles = rule('Keep test title paths unique within overlapping platforms and targets.', (context, bindings) => {
  const titles = new Map<string, Scope[]>();
  return {
    CallExpression(node) {
      const entry = registration(node, bindings);
      if (!entry?.title) return;
      const table = entry.name === 'test.each()' || entry.name === 'test.for()';
      if (table && /%[sdifjo#$%]|\$[\p{ID_Start}_$]/u.test(literal(entry.title) ?? '')) return;
      const entries = [entry, ...enclosing(node, bindings)];
      const path = entries.map((layer) => literal(layer.title)?.normalize('NFC'));
      if (path.includes(undefined)) return;
      const id = JSON.stringify([entry.group, ...path]);
      const previous = titles.get(id) ?? [];
      const scope = { platforms: filter(entries, 'platforms'), targets: filter(entries, 'targets') };
      const rows = table ? tableRows(node, bindings) : undefined;
      const repeated = rows?.type === 'ArrayExpression' && rows.elements.length > 1;
      if (repeated || previous.some((other) => overlaps(other.platforms, scope.platforms) && overlaps(other.targets, scope.targets))) {
        context.report({ node: entry.title, message: 'Duplicate title path. Use a distinct title, a row placeholder or disjoint platforms or targets.' });
      }
      previous.push(scope);
      titles.set(id, previous);
    },
  };
});

function restrictedBody(node: Call, bindings: Bindings): boolean {
  for (const parent of ancestors(node)) {
    if (!isCallback(parent) || parent.parent.type !== 'CallExpression') continue;
    const owner = bindings.path(parent.parent.callee);
    if (owner === 'test.setup' || hook(owner) === 'afterEach') return true;
  }
  return false;
}

function serialGroup(entry: Registration): boolean {
  const flag = option(entry.options, 'serial');
  return entry.group && flag?.type === 'Literal' && flag.value === true;
}

const memberOptions = ['retries', 'trace', 'video', 'session', 'sessions', 'platforms', 'targets', 'only', 'skip', 'fail'];
const forbidden = new Set(['test.only', 'describe.only', 'test.skip', 'test.todo', 'test.fixme', 'test.skipIf()', 'test.runIf()', 'test.fail', 'describe.fail', 'describe.skip']);

export const validTestModifiers = rule('Use test modifiers only where the runner accepts them.', (context, bindings) => {
  const registrations: Registration[] = [];
  const parallel = new Map<Call, Node>();
  function checkMode(options: Node | undefined) {
    const mode = option(options, 'mode');
    if (mode) {
      context.report({ node: mode, message: 'Replace mode with { serial: true } on describe() or { parallel: true | false } on describe.configure().' });
    }
  }
  return {
    CallExpression(node) {
      const name = bindings.path(node.callee);
      if (name === 'describe.configure') {
        const options = bindings.staticValue(node.arguments[0]);
        checkMode(options);
        const [group] = enclosing(node, bindings);
        const flag = option(options, 'parallel');
        if (group?.group && flag) parallel.set(group.node, flag);
        return;
      }
      if (name === 'test.todo' && node.arguments.length > 1) {
        context.report({ node, message: 'test.todo takes only a title. Use test.skip for a test with a body.' });
      }
      const modifier = name === 'test.skip' || name === 'test.fixme' || name === 'test.fail';
      if (modifier && unconditional(node) && restrictedBody(node, bindings)) {
        context.report({ node, message: 'Remove this modifier. Setup tests and afterEach hooks cannot change the test verdict.' });
      }
      const entry = registration(node, bindings);
      if (entry?.group) checkMode(entry.options);
      if (entry) registrations.push(entry);
    },
    'Program:exit'() {
      for (const entry of registrations) {
        const root = serialGroup(entry);
        const inside = [...enclosing(entry.node, bindings)].some(serialGroup);
        if (!root && !inside) continue;
        const flag = parallel.get(entry.node) ?? option(entry.options, 'parallel');
        const concurrent = flag?.type === 'Literal' && flag.value === true;
        if (flag && (root || !entry.group || concurrent)) {
          context.report({ node: flag, message: 'Remove parallel. A serial group runs on one worker.' });
        }
        const restricted = inside ? memberOptions : ['fail'];
        for (const name of restricted) {
          const value = option(entry.options, name);
          if (!value || (value.type === 'Identifier' && value.name === 'undefined')) continue;
          context.report({ node: value, message: `Remove ${name} here. The serial group runs as one unit.` });
        }
        const nested = root || (!entry.group && option(entry.options, 'serial'));
        const invalid = inside ? nested || forbidden.has(entry.name) : entry.name === 'describe.fail';
        if (invalid) {
          context.report({ node: entry.node.callee, message: 'Remove this modifier from the serial group. Skip the entire group or move the test outside it.' });
        }
      }
    },
  };
});
