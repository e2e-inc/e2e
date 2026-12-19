/**
 * A Next.js app's middleware (`middleware.ts`, or `proxy.ts` since Next.js
 * 16), read from its source without running it: its `config.matcher` as
 * written, which the app's own Next.js compiles (`nextjs-config.ts`), and
 * whether it may rewrite a request to any page.
 */

import { isBuiltin } from 'node:module';
import path from 'node:path';
import type { Argument, Expression, Program, PropertyKey } from 'oxc-parser';
import { oxcParser } from '../../config/typescript.ts';
import { scriptLang, type ModuleGraph } from './graph.ts';
import { visit } from './visit.ts';

/** Next.js's own modules, through which middleware makes its response. */
const NEXT_MODULE = /^next(?:\/|$)/u;

/** The text Next.js's rewrite, the method or its header, holds, in any case. */
const REWRITE = /rewrite/iu;

/** A script the middleware may import. */
const SCRIPT = /\.[cm]?[jt]sx?$/u;

/** The program `text`, the content of `file`, holds; undefined when it does not parse. */
function parse(file: string, text: string): Program | undefined {
  const parsed = oxcParser().parseSync(file, text, { lang: scriptLang(path.extname(file)) });
  return parsed.errors.length === 0 ? parsed.program : undefined;
}

/** The name a property's `key` writes, or undefined for a computed one. */
function keyName(key: PropertyKey, computed: boolean): string | undefined {
  if (computed) {
    return key.type === 'Literal' && typeof key.value === 'string' ? key.value : undefined;
  }

  return key.type === 'Identifier' ? key.name : key.type === 'Literal' ? String(key.value) : undefined;
}

/** The value `node` writes as JSON would: undefined for anything it does not write as such. */
function literal(node: Expression | null): { readonly value: unknown } | undefined {
  switch (node?.type) {
    case 'Literal':
      return typeof node.value === 'bigint' || node.value instanceof RegExp ? undefined : { value: node.value };
    case 'TemplateLiteral':
      return node.expressions.length === 0 && typeof node.quasis[0]?.value.cooked === 'string' ? { value: node.quasis[0].value.cooked } : undefined;
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return literal(node.expression);
    case 'ArrayExpression': {
      const items = node.elements.map((element) => (element === null || element.type === 'SpreadElement' ? undefined : literal(element)));
      return items.every((item) => item !== undefined) ? { value: items.map((item) => item.value) } : undefined;
    }
    case 'ObjectExpression': {
      const entries = node.properties.map((property) => {
        const name = property.type === 'Property' && property.kind === 'init' && !property.method ? keyName(property.key, property.computed) : undefined;
        const value = name === undefined || property.type !== 'Property' ? undefined : literal(property.value);
        return name === undefined || value === undefined ? undefined : ([name, value.value] as const);
      });
      return entries.every((entry) => entry !== undefined) ? { value: Object.fromEntries(entries) } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * The `config.matcher` the middleware in `file` exports, as written, which
 * the app's own Next.js compiles; undefined when it runs for every path:
 * without one, or for one not written as a literal.
 */
export function middlewareMatcher(file: string, text: string): unknown {
  const program = parse(file, text);

  for (const statement of program?.body ?? []) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : null;
    const config = declaration?.type === 'VariableDeclaration' && declaration.kind === 'const' ? declaration.declarations.find(({ id }) => id.type === 'Identifier' && id.name === 'config') : undefined;
    const value = config === undefined ? undefined : literal(config.init)?.value;

    if (typeof value === 'object' && value !== null && 'matcher' in value) {
      return value.matcher;
    }
  }

  return undefined;
}

/**
 * Whether a response `program` makes may name a header this cannot read,
 * which may be `x-middleware-rewrite`, as Next.js rewrites by: a header set
 * or appended by a name not written as a string, a computed property or
 * member, response headers not written as an object, or a response init
 * not written as one. The headers of the request Next.js passes on are no
 * response's. So may a name or string that holds `rewrite` once its
 * escapes are read, which the text does not show as written.
 */
function namesUnknownHeader(program: Program): boolean {
  const requestHeaders = new Set<number>();
  let unknown = false;

  const literalInit = (init: Argument | undefined): boolean => init === undefined || init.type === 'ObjectExpression' || (init.type === 'Literal' && typeof init.value === 'number');

  visit(program, {
    CallExpression({ callee, arguments: args }) {
      const method = callee.type === 'MemberExpression' ? keyName(callee.property, callee.computed) : undefined;
      const owner = callee.type === 'MemberExpression' && callee.object.type === 'MemberExpression' ? keyName(callee.object.property, callee.object.computed) : undefined;
      const [name] = args;

      if ((method === 'set' || method === 'append') && owner !== 'searchParams' && owner !== 'cookies' && literal(name?.type === 'SpreadElement' ? null : (name ?? null)) === undefined) {
        unknown = true;
      }

      if ((method === 'next' && !literalInit(args[0])) || ((method === 'json' || method === 'redirect') && !literalInit(args[1]))) {
        unknown = true;
      }
    },
    NewExpression({ callee, arguments: args }) {
      if (callee.type === 'Identifier' && (callee.name === 'Response' || callee.name === 'NextResponse') && !literalInit(args[1])) {
        unknown = true;
      }
    },
    MemberExpression(node) {
      unknown ||= node.computed && node.property.type !== 'Literal';
    },
    Identifier({ name }) {
      unknown ||= REWRITE.test(name);
    },
    Literal({ value }) {
      unknown ||= typeof value === 'string' && REWRITE.test(value);
    },
    TemplateLiteral({ quasis }) {
      unknown ||= quasis.some(({ value }) => REWRITE.test(value.cooked ?? value.raw));
    },
    ObjectExpression({ start, properties }) {
      for (const property of properties) {
        if (property.type === 'SpreadElement') {
          unknown = true;
          continue;
        }

        const name = keyName(property.key, property.computed);

        // Visitors enter an object before the objects it holds.
        if (name === 'request' && property.value.type === 'ObjectExpression') {
          requestHeaders.add(property.value.start);
        }

        unknown ||= name === undefined || (name === 'headers' && property.value.type !== 'ObjectExpression' && !requestHeaders.has(start));
      }
    },
  });

  return unknown;
}

/**
 * Whether the middleware in `file` may rewrite a request to any page: when
 * what it imports names `rewrite`, or `x-middleware-rewrite`, in any case,
 * may name a header this cannot read, imports a package other than
 * Next.js, or a module this cannot find.
 */
export function middlewareMayRewrite(graph: ModuleGraph, file: string): boolean {
  const closure = graph.closure(file);

  // The matcher in its text decides which paths it runs for, so the file
  // counts for every path, as it does when what it imports is read below.
  graph.text(file);

  if (closure.unknown) {
    return true;
  }

  for (const module of [...closure.files].filter((candidate) => SCRIPT.test(candidate))) {
    const text = graph.text(module);

    if (REWRITE.test(text) || graph.externalImports(module).some((specifier) => !NEXT_MODULE.test(specifier) && !isBuiltin(specifier))) {
      return true;
    }

    const program = parse(module, text);

    if (program === undefined || namesUnknownHeader(program)) {
      return true;
    }
  }

  return false;
}
