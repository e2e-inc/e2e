import type { Context, CreateRule, ESTree, RuleMeta, Scope, SourceCode, Variable } from '@oxlint/plugins';

export type Node = ESTree.Node;
export type Call = ESTree.CallExpression;
export type Callback = ESTree.Function | ESTree.ArrowFunctionExpression;

const modules = new Set([
  'e2e',
  '@e2e-dev/core',
  '@e2e-dev/core/engine',
  '@e2e-dev/web',
  '@e2e-dev/web/engine',
  '@e2e-dev/mobile',
  '@e2e-dev/mobile/engine',
  '@e2e-dev/mobile-experimental',
  '@e2e-dev/mobile-experimental/engine',
  '@e2e-dev/desktop',
  '@e2e-dev/desktop/engine',
  '@e2e-dev/electron',
  '@e2e-dev/electron/engine',
]);

export function unwrap(node: Node | null | undefined): Node | undefined {
  while (node) {
    switch (node.type) {
      case 'ChainExpression':
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
      case 'TSNonNullExpression':
      case 'TSTypeAssertion':
      case 'TSInstantiationExpression':
        node = node.expression;
        break;
      default:
        return node;
    }
  }
  return undefined;
}

export function literal(node: Node | null | undefined): string | undefined {
  const value = unwrap(node);
  if (value?.type === 'Literal' && typeof value.value === 'string') return value.value;
  if (value?.type === 'TemplateLiteral' && !value.expressions.length) return value.quasis[0]?.value.cooked ?? undefined;
  if (value?.type === 'BinaryExpression' && value.operator === '+') {
    const left = literal(value.left);
    const right = literal(value.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

export function key(node: Node): string | undefined {
  if (node.type !== 'MemberExpression' && node.type !== 'Property') return undefined;
  const name = node.type === 'Property' ? node.key : node.property;
  if (!node.computed && name.type === 'Identifier') return name.name;
  return literal(name);
}

function lookupOption(
  obj: Extract<Node, { type: 'ObjectExpression' }>,
  name: string,
  bindings: Bindings | undefined,
  depth = 0,
): { found: true; value: Node | undefined } | { found: false } {
  for (let i = obj.properties.length - 1; i >= 0; i -= 1) {
    const prop = obj.properties[i];
    if (!prop) continue;
    if (prop.type === 'Property') {
      if (key(prop) === name) return { found: true, value: unwrap(prop.value) };
      continue;
    }
    const spread = depth < 8 ? bindings?.staticValue(prop.argument) : undefined;
    if (spread?.type !== 'ObjectExpression') return { found: true, value: undefined };
    const nested = lookupOption(spread, name, bindings, depth + 1);
    if (nested.found) return nested;
  }
  return { found: false };
}

export function option(options: Node | undefined, name: string, bindings?: Bindings): Node | undefined {
  const obj = unwrap(options);
  if (obj?.type !== 'ObjectExpression') return undefined;
  const result = lookupOption(obj, name, bindings);
  return result.found ? result.value : undefined;
}

export function enabled(value: Node | undefined): boolean {
  const text = literal(value);
  return (value?.type === 'Literal' && value.value === true) || (text !== undefined && text !== '');
}

export function isCallback(node: Node | undefined): node is Callback {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression' || node?.type === 'FunctionDeclaration';
}

export function* ancestors(node: Node): Generator<Node> {
  for (let parent = node.parent; parent; parent = parent.parent) yield parent;
}

export function inBranch(node: Node, boundary?: Callback): boolean {
  let child = node;
  for (const parent of ancestors(node)) {
    if (boundary ? parent === boundary : isCallback(parent)) return false;
    if (parent.type === 'LogicalExpression' && parent.right === child) return true;
    if (parent.type === 'IfStatement' || parent.type === 'ConditionalExpression' || parent.type === 'SwitchCase') {
      if (parent.test !== child) return true;
    }
    child = parent;
  }
  return false;
}

function memberPath(base: string | undefined, name: string | undefined): string | undefined {
  if (base === undefined || name === undefined) return undefined;
  if (base === '' || (base === 'test' && name === 'describe')) return name;
  return base + '.' + name;
}

const fixtures = new Set(['agent', 'app', 'session', 'screen', 'credentials', 'secrets']);
const factories = new Set(['test.each', 'test.for', 'test.runIf', 'test.skipIf']);
const fixtureTypes = new Map([
  ['Agent', 'agent'],
  ['App', 'app'],
  ['WebApp', 'app'],
  ['MobileApp', 'app'],
  ['DesktopApp', 'app'],
  ['ElectronApp', 'app'],
  ['APIRequest', 'request'],
  ['SetupSession', 'session'],
  ['Screen', 'screen'],
  ['WindowScreen', 'screen'],
  ['WebScreen', 'screen'],
  ['FrameScreen', 'screen'],
  ['MobileScreen', 'screen'],
  ['DesktopScreen', 'screen'],
  ['ElectronScreen', 'screen'],
  ['Credentials', 'credentials'],
  ['Secrets', 'secrets'],
]);

function importedE2EType(
  ref: ESTree.TSTypeName,
  bindings: Bindings,
): string | undefined {
  if (ref.type === 'Identifier') return bindings.typeImport(ref.name);
  if (ref.type === 'TSQualifiedName' && ref.left.type === 'Identifier' && bindings.typeImport(ref.left.name) === '') {
    return ref.right.name;
  }
  return undefined;
}

export function paramTypeName(node: Node, bindings: Bindings): string | undefined {
  if (node.type !== 'Identifier') return undefined;
  const def = bindings.variable(node)?.defs[0];
  if (def?.type !== 'Parameter' || def.name.type !== 'Identifier') return undefined;
  const annotation = def.name.typeAnnotation?.typeAnnotation;
  if (annotation?.type !== 'TSTypeReference') return undefined;
  return importedE2EType(annotation.typeName, bindings);
}

export class Bindings {
  #typeImports: Map<string, string> | undefined;

  constructor(readonly source: SourceCode) {}

  typeImport(local: string): string | undefined {
    if (!this.#typeImports) {
      const imports = new Map<string, string>();
      for (const stmt of this.source.ast.body) {
        if (stmt.type !== 'ImportDeclaration' || !modules.has(stmt.source.value)) continue;
        for (const spec of stmt.specifiers) {
          if (spec.type === 'ImportNamespaceSpecifier') {
            imports.set(spec.local.name, '');
          } else if (spec.type === 'ImportSpecifier') {
            const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
            imports.set(spec.local.name, imported);
          }
        }
      }
      this.#typeImports = imports;
    }
    return this.#typeImports.get(local);
  }

  variable(node: Node): Variable | undefined {
    if (node.type !== 'Identifier') return undefined;
    for (let scope: Scope | null = this.source.getScope(node); scope; scope = scope.upper) {
      const variable = scope.set.get(node.name);
      if (variable) return variable;
    }
    return undefined;
  }

  init(node: Node): Node | undefined {
    const def = this.variable(node)?.defs[0]?.node;
    if (def?.type === 'VariableDeclarator' && def.id.type === 'Identifier') return unwrap(def.init);
    return undefined;
  }

  staticValue(value: Node | undefined): Node | undefined {
    const node = unwrap(value);
    if (node?.type !== 'Identifier') return node;
    const def = this.variable(node)?.defs[0];
    if (def?.parent?.type !== 'VariableDeclaration' || def.parent.kind !== 'const') return node;
    return this.init(node) ?? node;
  }

  path(value: Node | undefined, depth = 0): string | undefined {
    const node = unwrap(value);
    if (!node || depth > 24) return undefined;
    if (node.type === 'MemberExpression') return memberPath(this.path(node.object, depth + 1), key(node));
    if (node.type === 'CallExpression') {
      const method = this.path(node.callee, depth + 1);
      if (method === 'createTest' || method === 'test.extend') return 'test';
      if (method && factories.has(method)) return method + '()';
      return undefined;
    }
    if (node.type !== 'Identifier') return undefined;
    const def = this.variable(node)?.defs[0];
    if (!def) return node.name;
    const decl = def.node;
    if (def.type === 'ImportBinding' && def.parent?.type === 'ImportDeclaration') {
      const from = def.parent.source.value;
      if (from === 'crypto' || from === 'node:crypto') {
        if (decl.type === 'ImportNamespaceSpecifier' || decl.type === 'ImportDefaultSpecifier') return 'crypto';
        if (decl.type === 'ImportSpecifier' && decl.imported.type === 'Identifier') return 'crypto.' + decl.imported.name;
      }
      if (!modules.has(from) && !from.startsWith('.')) return undefined;
      if (decl.type === 'ImportNamespaceSpecifier') return '';
      if (decl.type === 'ImportSpecifier') return decl.imported.type === 'Identifier' ? decl.imported.name : decl.imported.value;
    }
    const prop = def.name.parent;
    if (decl.type === 'VariableDeclarator') {
      const base = this.path(decl.init ?? undefined, depth + 1);
      if (decl.id.type === 'Identifier') return base;
      if (prop?.type === 'Property') return memberPath(base, key(prop));
    }
    if (def.type !== 'Parameter') return undefined;
    const typeName = paramTypeName(node, this);
    const typedFixture = typeName ? fixtureTypes.get(typeName) : undefined;
    if (typedFixture) return typedFixture;
    const hasAnnotation = def.name.type === 'Identifier' && !!def.name.typeAnnotation;
    if (hasAnnotation) return undefined;
    const name = prop?.type === 'Property' ? key(prop) : node.name;
    if (prop?.type === 'Property' && name === 'request') return 'request';
    if (name && fixtures.has(name)) return name;
    return undefined;
  }
}

export function rule(
  description: string,
  visit: (context: Context, bindings: Bindings) => ReturnType<CreateRule['create']>,
  meta: RuleMeta = {},
) {
  return {
    meta: { type: 'problem', docs: { description }, schema: [], ...meta },
    create(context: Context) {
      return visit(context, new Bindings(context.sourceCode));
    },
  } satisfies CreateRule;
}

export function config(context: Context): Record<string, unknown> {
  const first = context.options[0];
  if (first && typeof first === 'object' && !Array.isArray(first)) return first;
  return {};
}

export function isAgent(name: string | undefined): boolean {
  return name === 'agent.act' || name === 'agent.assert' || name === 'agent.waitFor' || name === 'agent.extract';
}
