/**
 * The module graph result reuse reads: what each file imports, found by
 * parsing it and resolved with oxc-resolver as the bundlers resolve it, by
 * the tsconfig of each app that may bundle the importer and the one nearest
 * it. A package under node_modules ends the walk, since the lockfile stands
 * for it. A workspace package, linked from elsewhere, is followed into its
 * files, with its manifest and every file its fields name for the import,
 * whatever the conditions.
 */

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Argument, Expression, Node, ParseResult } from 'oxc-parser';
import { ResolverFactory, type NapiResolveOptions, type ResolveResult, type TsconfigResult } from 'oxc-resolver';
import { GLOB_SYNTAX } from '@e2e-dev/core/lib/internal/globs';
import { isStrictlyInside } from '@e2e-dev/core/lib/internal/paths';
import { oxcParser } from '../../config/typescript.ts';
import { isInOwnPackage } from '../runtime-reads.ts';
import { memo } from '../result-inputs.ts';
import type { Framework, FrameworkTraits } from './index.ts';
import { visit } from './visit.ts';

/** The files a set of entries reaches through their imports. */
export type Closure = {
  /** The entries and every file they reach, absolute. */
  readonly files: ReadonlySet<string>;
  /** The directories a call such as `require.context` among them lists, absolute: a file added there may be one it loads. */
  readonly directories: ReadonlySet<string>;
  /**
   * Whether a file this follows imports a module this cannot find, or one
   * it names only at runtime, such as `import(name)`. A file of an installed
   * package does not count: the lockfile stands for what it loads.
   */
  readonly unknown: boolean;
  /**
   * A file Git does not list, such as a workspace package's build or a
   * package outside the repository, that counts for `unknown`: what it
   * loads may be any file beside it Git does not list either, which no
   * fallback to the repository's files holds.
   */
  readonly unlisted?: string | undefined;
};

/** What one file imports, resolved, with the specifiers that lead to no file this follows (`externals`). */
type Edges = {
  readonly files: readonly string[];
  readonly directories: readonly string[];
  readonly externals: readonly string[];
  readonly unknown: boolean;
};

/** Where one import leads: the project files to follow (none for a package or a built-in), or a module this cannot find. */
type Resolution = readonly string[] | 'unknown';

/** The fields of a package.json this reads, unchecked until read. */
type PackageManifest = {
  readonly name?: unknown;
  readonly exports?: unknown;
  readonly imports?: unknown;
  readonly main?: unknown;
  readonly module?: unknown;
  readonly browser?: unknown;
};

/**
 * A directory a script loads files of, relative to it or as a tsconfig
 * path maps it, and which of its files, absolute, load: every one for a
 * template `import()` or `require()`.
 */
type DirectoryImport = {
  readonly directory: string;
  readonly matches: (file: string) => boolean;
};

/**
 * What the module graph reads of a script: the specifiers it imports,
 * leaving out type-only imports, the directories it loads files of, and
 * whether it loads a module it names only at runtime or does not parse
 * (`unknown`).
 */
type ScriptImports = {
  readonly specifiers: readonly string[];
  readonly directories: readonly DirectoryImport[];
  readonly unknown: boolean;
};

/** The resolver of one tsconfig, the app's config file it reads, if any, and the directories its `paths` map a directory specifier to. */
type Family = {
  readonly configFile: string | undefined;
  readonly resolver: ResolverFactory;
  resolve(specifier: string, importer: string): ResolveResult;
  directories(specifier: string, importer: string): string[];
};

const SCRIPT_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.mts', '.cts'];

const RESOLVED_EXTENSIONS = [...SCRIPT_EXTENSIONS, '.json', '.mdx'];

/** The TypeScript files an import written with a JavaScript extension may name, as TypeScript and the bundlers read it. */
const EXTENSION_ALIAS = { '.js': ['.ts', '.tsx', '.js'], '.jsx': ['.tsx', '.jsx'], '.mjs': ['.mts', '.mjs'], '.cjs': ['.cts', '.cjs'] };

const STYLE_EXTENSIONS = ['.css', '.scss', '.sass', '.less'];

/** A string literal with no escapes or interpolation, as an `import()` argument. */
const PLAIN_STRING = /^(['"`])([^'"`\\$]+)\1$/u;

/** Text a script that reads `require` in any way holds. */
const MAY_REQUIRE = /\brequire\b/u;

/** A `\u` escape of an ASCII letter, which may spell a name such as `require` that the text then does not hold. */
const ESCAPE = /\\u(?:00|\{0*)(?:4[1-9a-f]|5[\da]|6[1-9a-f]|7[\da])/iu;

/**
 * A stylesheet's block comment, which references nothing, or a quoted
 * string, matched first so a `/*` inside one starts no comment.
 */
const STYLE_COMMENT = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\*[\s\S]*?\*\//gu;

/** A stylesheet reference to no file: a URL with a scheme (`data:`, `https:`), a protocol-relative URL, a fragment, or a value built at runtime (`var(--image)`). */
const STYLE_NON_FILE = /^(?:[a-z][a-z\d+.-]*:|\/\/|#)|\(/iu;

/**
 * A block of MDX, up to a blank line, that MDX reads as JavaScript: one
 * whose first line starts with `import` or `export`, which may span lines.
 */
const MDX_MODULE_BLOCK = /^(?:import|export)\b/u;

/** YAML frontmatter at the start of an MDX file, between `---` lines. */
const MDX_FRONTMATTER = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u;

/**
 * A query or fragment a bundler reads as options for the module, such as
 * `?raw`, which names no other file. A `#` that starts a specifier names
 * one of the package's `imports` instead.
 */
const RESOURCE_QUERY = /(?<=.)[?#].*$/su;

const PATH_SPECIFIER = /^(?:\.{1,2}(?:\/|$)|\/|file:)/u;

/** A relative path, which resolves against the importer's directory. */
const RELATIVE_PATH = /^\.{1,2}\//u;

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;

const PACKAGE_NAME = /^(@[^/]+\/[^/]+|[^/]+)/u;

/** A name npm installs no package under: a scope without a name, as the alias `@/` starts, or a package's `imports` key. */
const NOT_A_PACKAGE = /^(?:@[^/]*$|#)/u;

/** The conditions the resolver picks a package's file by: `packageTargets` counts every other file the package names. */
const PACKAGE_CONDITIONS = ['node', 'browser', 'import', 'require', 'default'];

/** `export {} from`, with nothing but space or comments around and between its braces. */
const EMPTY_EXPORT = /\bexport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\{(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\}(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*from\b/u;

/**
 * An `import type` statement, which every compiler drops. One whose names
 * are each marked `type` inside its braces may be kept for the module's
 * side effects, as `verbatimModuleSyntax` keeps it.
 */
const TYPE_IMPORT = /^import\s+type\b/u;

/** Whether a file is a TypeScript declaration file, which no bundler loads as a module. */
const DECLARATION_FILE = /\.d\.[cm]?ts$/u;

/** The language oxc parses a script with the extension `extension` as. */
export function scriptLang(extension: string): 'tsx' | 'ts' | 'jsx' {
  return extension === '.tsx' ? 'tsx' : extension.endsWith('ts') ? 'ts' : 'jsx';
}

/** Whether `file` is inside a node_modules directory, which the lockfile stands for. */
function isInstalled(file: string): boolean {
  return file.split(path.sep).includes('node_modules');
}

/**
 * `content` as UTF-8 text without a byte order mark, or undefined for one
 * that starts with a UTF-16 byte order mark, which this does not read.
 */
function decode(content: Buffer): string | undefined {
  return (content[0] === 0xff && content[1] === 0xfe) || (content[0] === 0xfe && content[1] === 0xff) ? undefined : content.toString('utf8').replace(/^﻿/u, '');
}

/**
 * The entry of a package's `exports` for `subpath` (`.` or `./name`), or of
 * its `imports` for a `#name`, as Node picks it: the exact key, else the
 * `*` pattern with the longest prefix, with the text its `*` matches.
 * Undefined when none matches.
 */
function exportsEntry(exports: unknown, subpath: string): { readonly value: unknown; readonly star?: string } | undefined {
  const keyed = typeof exports === 'object' && exports !== null && !Array.isArray(exports) && Object.keys(exports).some((key) => key.startsWith('.') || key.startsWith('#'));
  const entries: [string, unknown][] = keyed ? Object.entries(exports) : [['.', exports]];
  const exact = entries.find(([key]) => key === subpath && !key.includes('*'));

  if (exact !== undefined) {
    return { value: exact[1] };
  }

  let best: { readonly value: unknown; readonly star: string; readonly prefix: number; readonly length: number } | undefined;

  for (const [key, value] of entries) {
    const [prefix = '', suffix, ...rest] = key.split('*');
    const matches = suffix !== undefined && rest.length === 0 && subpath.length >= key.length && subpath.startsWith(prefix) && subpath.endsWith(suffix);

    if (matches && (best === undefined || prefix.length > best.prefix || (prefix.length === best.prefix && key.length > best.length))) {
      best = { value, star: subpath.slice(prefix.length, subpath.length - suffix.length), prefix: prefix.length, length: key.length };
    }
  }

  return best;
}

/**
 * Every target an `exports` or `imports` entry may pick, whatever the
 * conditions, but `types`, which picks none a runtime loads, with `star`
 * in place of each `*`: a path relative to the package, or, in `imports`,
 * a package.
 */
function exportTargets(value: unknown, star: string | undefined): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => exportTargets(item, star));
  }

  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([condition, target]) => (condition === 'types' ? [] : exportTargets(target, star)));
  }

  return typeof value === 'string' ? [value.replaceAll('*', star ?? '*')] : [];
}

/**
 * The modules an `import()` or `require()` argument names: a string, either
 * branch of a conditional between them, or, for a template whose start
 * names a directory, every file under that directory, which a bundler
 * bounds it to. Undefined for any other argument, which names its module
 * only at runtime.
 */
function moduleNames(node: Expression): { readonly specifiers: readonly string[]; readonly directories: readonly string[] } | undefined {
  if (node.type === 'ParenthesizedExpression' || node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression') {
    return moduleNames(node.expression);
  }

  if (node.type === 'Literal') {
    return typeof node.value === 'string' ? { specifiers: [node.value], directories: [] } : undefined;
  }

  if (node.type === 'TemplateLiteral') {
    const start = node.quasis[0]?.value.cooked;

    if (start === undefined || start === null) {
      return undefined;
    }

    if (node.expressions.length === 0) {
      return { specifiers: [start], directories: [] };
    }

    const directory = start.slice(0, start.lastIndexOf('/') + 1);
    return directory === '' || directory.startsWith('/') ? undefined : { specifiers: [], directories: [directory] };
  }

  if (node.type === 'ConditionalExpression') {
    const consequent = moduleNames(node.consequent);
    const alternate = moduleNames(node.alternate);

    return consequent === undefined || alternate === undefined ? undefined : { specifiers: [...consequent.specifiers, ...alternate.specifiers], directories: [...consequent.directories, ...alternate.directories] };
  }

  return undefined;
}

/** The filter of a context call without one, as webpack's: every file. */
const EVERY_CONTEXT_FILE = { pattern: String.raw`^\.\/.*$`, flags: '' };

/** The options of a glob call that change how its files load, not which. */
const LOADING_OPTIONS = new Set(['eager', 'import', 'query']);

/** The dotted name a callee is written as, such as `import.meta.glob`, or undefined for any other callee. */
function calleeName(node: Node): string | undefined {
  if (node.type === 'Identifier') {
    return node.name;
  }

  if (node.type === 'MetaProperty') {
    return `${node.meta.name}.${node.property.name}`;
  }

  if (node.type === 'MemberExpression' && !node.computed) {
    const object = calleeName(node.object);
    return object === undefined ? undefined : `${object}.${node.property.name}`;
  }

  return undefined;
}

/**
 * The files a context call, as `require.context(directory, recursive,
 * filter)`, in `file` loads: those under the directory, or in it alone
 * when not recursive, whose path relative to it, as `./name.ts`, the filter
 * matches, or that path without its extension, or for an index file its
 * directory, as `./name` and `./name/`, which webpack tests as well.
 * Undefined for a directory not relative to `file`, or any argument that
 * is not a literal.
 */
function contextImport(file: string, [directory, recursive, filter, ...rest]: readonly Argument[]): DirectoryImport | undefined {
  const deep = recursive === undefined ? true : recursive.type === 'Literal' && typeof recursive.value === 'boolean' ? recursive.value : undefined;
  const regex = filter === undefined ? EVERY_CONTEXT_FILE : filter.type === 'Literal' && 'regex' in filter ? filter.regex : undefined;

  if (directory?.type !== 'Literal' || typeof directory.value !== 'string' || !RELATIVE_PATH.test(directory.value) || deep === undefined || regex === undefined || rest.length > 0) {
    return undefined;
  }

  const root = path.resolve(path.dirname(file), directory.value);
  // A global or sticky regex keeps its place between tests.
  const filtered = new RegExp(regex.pattern, regex.flags.replace(/[gy]/gu, ''));

  return {
    directory: directory.value,
    matches: (candidate) => {
      const request = `./${path.relative(root, candidate).split(path.sep).join('/')}`;
      const bare = request.slice(0, request.length - path.posix.extname(request).length);
      const names = [request, bare, ...(bare.endsWith('/index') ? [bare.slice(0, -'index'.length), bare.slice(0, -'/index'.length)] : [])];

      return (deep || path.dirname(candidate) === root) && names.some((name) => filtered.test(name));
    },
  };
}

/**
 * The files a glob call, as `import.meta.glob(globs, options)`, in `file`
 * loads: those a glob relative to it matches and no glob after a `!` does,
 * each listed from the directory its glob starts in. Undefined for a glob
 * not relative to `file`, any argument that is not a literal, or an option
 * that may change which files match.
 */
function globImports(file: string, [globs, options, ...rest]: readonly Argument[]): DirectoryImport[] | undefined {
  const elements = globs?.type === 'ArrayExpression' ? globs.elements : [globs];
  const patterns = elements.flatMap((element) => (element?.type === 'Literal' && typeof element.value === 'string' ? [element.value] : []));
  const included = patterns.filter((pattern) => !pattern.startsWith('!'));
  const excluded = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));
  const loading = options === undefined || (options.type === 'ObjectExpression' && options.properties.every((property) => property.type === 'Property' && !property.computed && property.key.type === 'Identifier' && LOADING_OPTIONS.has(property.key.name)));

  if (patterns.length !== elements.length || included.length === 0 || !loading || rest.length > 0 || !patterns.every((pattern) => RELATIVE_PATH.test(pattern.replace(/^!/u, '')))) {
    return undefined;
  }

  const directory = path.dirname(file);

  const matches = (candidate: string): boolean => {
    const relative = path.relative(directory, candidate).split(path.sep).join('/');
    const name = relative.startsWith('../') ? relative : `./${relative}`;

    return included.some((pattern) => path.matchesGlob(name, pattern)) && !excluded.some((pattern) => path.matchesGlob(name, pattern));
  };

  return included.map((pattern) => {
    const parts = pattern.split('/');
    const start = parts.findIndex((part) => GLOB_SYNTAX.test(part));

    return { directory: `${parts.slice(0, start === -1 ? -1 : start).join('/')}/`, matches };
  });
}

/** What of a parse `scriptImports` reads, as text, to tell a lazy parse's apart from an eager one's. */
function recordFields({ errors, module }: ParseResult): string {
  return JSON.stringify([
    errors.map((error) => error.severity),
    module.staticImports.map((statement) => [statement.start, statement.end, statement.moduleRequest.value, statement.entries.map((entry) => entry.isType)]),
    module.staticExports.map((statement) => statement.entries.map((entry) => [entry.isType, entry.moduleRequest?.value])),
    module.dynamicImports.map(({ moduleRequest }) => [moduleRequest.start, moduleRequest.end]),
    module.importMetas.length,
  ]);
}

/** Sources that use each part of a parse `scriptImports` reads, one of them with an error. */
const RECORD_CHECKS = ["import a, { type B } from './a';\nimport type { C } from './c';\nimport {} from './h';\nexport { d, type E } from './d';\nexport * from './f';\nawait import('./g');\nimport.meta.url;\n", "import { from './broken';\n"];

let lazyChecked = false;

/**
 * `source` parsed lazily: oxc-parser builds the tree only once it is read,
 * which most files never need, so the parse costs about half. The first
 * parse checks the lazy parse gives what `scriptImports` reads as an eager
 * one does, and throws when it does not: the option is an experiment that
 * may change, and the analysis then fails, so the run keeps no pass.
 */
function lazyParse(file: string, source: string, lang: ReturnType<typeof scriptLang>): ParseResult & { readonly dispose?: () => void } {
  const parse = (name: string, text: string, as: ReturnType<typeof scriptLang>): ParseResult & { readonly dispose?: () => void } =>
    oxcParser().parseSync(name, text, {
      lang: as,
      // @ts-expect-error -- `experimentalLazy` is an experiment of oxc-parser's, which its types leave out.
      experimentalLazy: true,
    });

  if (!lazyChecked) {
    for (const check of RECORD_CHECKS) {
      const lazy = parse('check.ts', check, 'ts');
      const same = recordFields(lazy) === recordFields(oxcParser().parseSync('check.ts', check, { lang: 'ts' }));

      lazy.dispose?.();

      if (!same) {
        throw new Error("oxc-parser's lazy parse no longer gives the module record an eager parse does");
      }
    }

    lazyChecked = true;
  }

  return parse(file, source, lang);
}

/**
 * What the script `file` imports, as `ModuleGraph` reads it from `source`,
 * with the framework's bundler calls that load a directory's files.
 * `lazily` parses without the tree, which serves a file whose imports
 * all show in the module record.
 */
function scriptImports(file: string, source: string, { contextCalls, globCalls }: Pick<FrameworkTraits, 'contextCalls' | 'globCalls'>, rawTransfer: boolean, lazily = rawTransfer && !MAY_REQUIRE.test(source) && !ESCAPE.test(source) && !EMPTY_EXPORT.test(source)): ScriptImports {
  const lang = scriptLang(path.extname(file));
  const lazy = lazily ? lazyParse(file, source, lang) : undefined;
  const parsed = lazy ?? oxcParser().parseSync(file, source, { lang, rawTransfer });
  const { errors, module } = parsed;
  // A `require` that `createRequire` makes may load any module.
  let unknown = errors.some((error) => error.severity === 'Error') || source.includes('createRequire');
  const specifiers = [
    ...module.staticImports.filter((statement) => statement.entries.some((entry) => !entry.isType) || !TYPE_IMPORT.test(source.slice(statement.start, statement.end))).map((statement) => statement.moduleRequest.value),
    ...module.staticExports.flatMap((statement) => statement.entries.filter((entry) => !entry.isType).flatMap((entry) => entry.moduleRequest?.value ?? [])),
  ];
  const directories: DirectoryImport[] = [];

  const add = (argument: Expression | undefined): void => {
    const names = argument === undefined ? undefined : moduleNames(argument);

    if (names === undefined) {
      unknown = true;
    } else {
      specifiers.push(...names.specifiers);
      directories.push(...names.directories.map((directory) => ({ directory, matches: () => true })));
    }
  };

  // The module record holds each `import()` but leaves out `require()`,
  // TypeScript's `import x = require()`, `new URL('./x', import.meta.url)`,
  // and `export {} from './x'`, which loads its module for its side
  // effects. The AST is read only for a file whose text could hold one, or
  // whose `import()` takes no plain string: reading it costs more. A call
  // on `import.meta` shows in the module record, one on `require` by its name.
  const literals = module.dynamicImports.map(({ moduleRequest }) => PLAIN_STRING.exec(source.slice(moduleRequest.start, moduleRequest.end))?.[2]);

  if (lazy !== undefined) {
    // `import.meta` matters only in a call of the framework's on it, or in
    // `new URL(path, import.meta.url)`, whose names the text then holds.
    const metas = module.importMetas.length > 0 && ['URL', ...[...contextCalls, ...globCalls].filter((call) => call.startsWith('import.meta.')).map((call) => call.slice('import.meta.'.length))].some((name) => source.includes(name));

    // What the parse holds is gone once it is disposed.
    lazy.dispose?.();

    return literals.includes(undefined) || metas ? scriptImports(file, source, { contextCalls, globCalls }, rawTransfer, false) : { specifiers: [...specifiers, ...literals.filter((literal) => literal !== undefined)], directories, unknown };
  }

  // `require` read in any other way than called, such as an alias of it
  // or a binding of the name, may load any module, but in a context call.
  let names = 0;
  let calls = 0;

  visit(parsed.program, {
    ImportExpression({ source: argument }) {
      add(argument);
    },
    CallExpression(node) {
      const { callee, arguments: [argument] } = node;
      const name = calleeName(callee);


      if (contextCalls.some((call) => call === name)) {
        const context = contextImport(file, node.arguments);

        calls += callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'require' ? 1 : 0;
        unknown ||= context === undefined;
        directories.push(...(context === undefined ? [] : [context]));
      }

      if (globCalls.some((call) => call === name)) {
        const globbed = globImports(file, node.arguments);

        unknown ||= globbed === undefined;
        directories.push(...(globbed ?? []));
      }

      if (callee.type === 'Identifier' && callee.name === 'require') {
        calls++;
        add(argument === undefined || argument.type === 'SpreadElement' ? undefined : argument);
      }
    },
    Identifier({ name }) {
      if (name === 'require') {
        names++;
      }
    },
    NewExpression({ callee, arguments: [target, base] }) {
      // A URL beside the module names a file a bundler copies as an asset
      // and Node reads where it is. One built at runtime may name any file.
      const url = base?.type === 'MemberExpression' && base.object.type === 'MetaProperty' && base.object.meta.name === 'import' ? (base.computed ? (base.property.type === 'Literal' ? base.property.value : undefined) : base.property.name) : undefined;

      if (callee.type === 'Identifier' && callee.name === 'URL' && url === 'url') {
        const named = target === undefined || target.type === 'SpreadElement' ? undefined : moduleNames(target);

        if (named === undefined || named.directories.length > 0) {
          unknown = true;
        } else {
          specifiers.push(...named.specifiers.filter((value) => !URL_SCHEME.test(value)).map((value) => (value.startsWith('.') || value.startsWith('/') ? value : `./${value}`)));
        }
      }
    },
    TSImportEqualsDeclaration({ importKind, moduleReference }) {
      if (importKind !== 'type' && moduleReference.type === 'TSExternalModuleReference') {
        specifiers.push(moduleReference.expression.value);
      }
    },
    ExportNamedDeclaration(statement) {
      if (statement.exportKind !== 'type' && statement.declaration === null && statement.specifiers.length === 0 && statement.source !== null) {
        specifiers.push(statement.source.value);
      }
    },
  });

  return { specifiers, directories, unknown: unknown || names > calls };
}

/** The module graph of one analysis: each file is read once. */
export class ModuleGraph {
  private readonly rawTransfer = oxcParser().rawTransferSupported();
  private readonly edges = new Map<string, Edges>();
  private readonly closures = new Map<string, Closure>();
  private readonly resolved = new Map<string, Map<string, Resolution>>();
  private readonly manifestContents = new Map<string, Buffer | null>();
  private readonly manifests = new Map<string, PackageManifest | null>();
  private readonly trees = new Map<string, readonly string[] | null>();
  private readonly families = new Map<string, Family>();
  private readonly nearestTsconfigs = new Map<string, TsconfigResult | null>();
  private readonly decisive = new Set<string>();
  private readonly tsconfigsRead = new Set<string>();
  private readonly packageDirectories = new Map<string, string | null>();
  private readonly scopes = new Map<string, string>();
  private readonly mapping = new Set<string>();
  private readonly modulesDirectories = new Map<string, string | null>();
  private readonly directoryNames = new Map<string, readonly string[]>();
  private readonly base: ResolverFactory;
  private readonly styleReference: RegExp;

  /**
   * `framework` holds the root of each app (`appRoots`), whose tsconfig its
   * bundler resolves by, the bundler aliases of each app, by its root
   * (`aliases`), a key that ends in `$` matching the name alone, the
   * at-rules a stylesheet names a file with (`styleAtRules`), and the calls
   * its bundlers load the files of a directory (`contextCalls`) or of
   * globs (`globCalls`) with.
   * `repositoryFiles` is every file of the repository Git does not ignore,
   * absolute, and `commands` the scripts without an extension that an
   * app's command runs, which it reads as JavaScript, as Node runs one.
   */
  constructor(
    private readonly projectRoot: string,
    private readonly framework: Pick<FrameworkTraits, 'styleAtRules' | 'contextCalls' | 'globCalls'> & Pick<Framework, 'appRoots' | 'aliases'>,
    private readonly repositoryFiles: ReadonlySet<string>,
    private readonly commands: ReadonlySet<string>,
  ) {
    this.base = new ResolverFactory(this.options([], undefined));
    // CSS's `@import` and Sass's `@use` and `@forward` name a file, as do
    // the framework's own at-rules, and so does a `url()`. Less puts its
    // options, such as `(reference)`, before the file. A CSS Module's
    // `composes` and `@value` name one after `from`, unless it is `global`,
    // or the name of a value that holds the file, which resolves to none.
    this.styleReference = new RegExp(String.raw`@(?:${['import', 'use', 'forward', ...framework.styleAtRules].join('|')})\s+(?:\([^)]*\)\s*)?(?:url\(\s*)?['"]?([^'")\s;]+)|url\(\s*['"]?([^'")\s]+)|(?:\bcomposes\s*:|@value\s)[^;{}]*?\bfrom\s+['"]?([^'"\s;]+)`, 'gu');

    // The tsconfig.json or jsconfig.json nearest the project and each app,
    // and those it extends, count among `decisiveFiles` whether or not an
    // import is resolved there: otherwise the first bare import resolved in
    // a directory would read it.
    for (const directory of [projectRoot, ...framework.appRoots]) {
      this.nearestTsconfig(path.join(directory, 'index.ts'));
    }
  }

  /** `file`'s text, read again. */
  text(file: string): string {
    this.decisive.add(file);
    const content = readFileSync(file);
    return decode(content) ?? content.toString('utf8');
  }

  /**
   * The files `entry` reaches through their imports, itself included.
   * Several entries are walked together, with each file read once. Only a
   * single entry's closure is kept.
   */
  closure(entry: string | readonly string[]): Closure {
    return typeof entry === 'string' ? memo(this.closures, entry, () => this.walk([entry])) : this.walk(entry);
  }

  /**
   * The files whose content the graph read to decide more than their own
   * hash, as a package.json, a tsconfig, or a module read for routing.
   */
  decisiveFiles(): ReadonlySet<string> {
    return this.decisive;
  }

  /**
   * The specifiers `file` imports that lead to no file this follows, such
   * as built-in modules, installed packages, and URLs.
   */
  externalImports(file: string): readonly string[] {
    return this.edgesOf(file).externals;
  }

  /** The files `entries` reach through their imports, themselves included. */
  private walk(entries: readonly string[]): Closure {
    const files = new Set(entries);
    const directories = new Set<string>();
    const pending = [...entries];
    let unknown = false;
    let unlisted: string | undefined;

    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      const edges = this.edgesOf(file);
      const listed = this.repositoryFiles.has(file);
      const counts = edges.unknown && (listed || !isInstalled(file));

      unknown ||= counts;

      for (const directory of edges.directories) {
        directories.add(directory);
      }

      if (counts && !listed) {
        unlisted ??= file;
      }

      for (const next of edges.files) {
        if (!files.has(next)) {
          files.add(next);
          pending.push(next);
        }
      }
    }

    return { files, directories, unknown, unlisted };
  }

  /** What `file` imports, resolved. */
  private edgesOf(file: string): Edges {
    return memo(this.edges, file, () => {
      const imports = this.readImports(file);
      const files: string[] = [];
      const directories: string[] = [];
      const externals: string[] = [];
      let unknown = imports.unknown;
      const style = STYLE_EXTENSIONS.includes(path.extname(file));

      // A directory not relative to the importer is one a tsconfig path
      // maps, as `@/locales/` may be.
      for (const { directory, matches } of imports.directories) {
        const roots = RELATIVE_PATH.test(directory) ? [path.resolve(path.dirname(file), directory)] : this.familiesOf(file).flatMap((family) => family.directories(directory, file));
        const trees = roots.map((root) => this.tree(root));

        unknown ||= trees.length === 0 || trees.includes(null);
        directories.push(...roots);
        files.push(...trees.flatMap((tree) => (tree ?? []).filter(matches)));
      }

      for (const specifier of imports.specifiers) {
        const resolution = style ? this.resolveStyle(specifier, file) : this.resolve(specifier, file);

        if (resolution === 'unknown') {
          unknown = true;
        } else if (resolution.length === 0) {
          externals.push(specifier);
        } else {
          files.push(...resolution);
        }
      }

      return { files, directories, externals, unknown };
    });
  }

  /**
   * Every file under `directory`, hidden ones included, or null for a
   * directory outside the project, or one that holds a link or a
   * node_modules directory, which a bundler may list in a way this does not.
   */
  private tree(directory: string): readonly string[] | null {
    return memo(this.trees, directory, () => {
      if (directory !== this.projectRoot && !isStrictlyInside(this.projectRoot, directory)) {
        return null;
      }

      try {
        const entries = readdirSync(directory, { recursive: true, withFileTypes: true });
        return entries.some((entry) => entry.isSymbolicLink() || (entry.isDirectory() && entry.name === 'node_modules')) ? null : entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
      } catch {
        return null;
      }
    });
  }

  /**
   * Where the bundler aliases of the app `importer` is in lead `specifier`,
   * which a bundler loads in place of where it leads otherwise: undefined
   * when no alias names it. Node loads neither, so both count. A key
   * `name$` is the name alone, and any other name is also the start of a
   * path. A target is not aliased again. A module outside every app, as
   * one of a workspace package, is one any app may bundle, with its
   * aliases.
   */
  private aliased(specifier: string, importer: string): Resolution | undefined {
    let found: string[] | undefined;
    const outside = ![...this.framework.aliases.keys()].some((root) => importer.startsWith(`${root}${path.sep}`));

    for (const [root, aliases] of this.framework.aliases) {
      if (!outside && !importer.startsWith(`${root}${path.sep}`)) {
        continue;
      }

      for (const [key, targets] of aliases) {
        const name = key.replace(/\$$/u, '');
        const rest = specifier === name ? '' : name === key && specifier.startsWith(`${name}/`) ? specifier.slice(name.length) : undefined;

        for (const target of rest === undefined ? [] : targets) {
          const resolution = this.resolveFrom(`${target}${rest}`, importer);

          if (resolution === 'unknown') {
            return 'unknown';
          }

          found = [...(found ?? []), ...resolution];
        }
      }
    }

    return found;
  }

  /**
   * The specifiers `file` imports: from the parsed module for a script,
   * leaving out type-only imports, and from the text for a stylesheet's
   * `@import` and `url()` of files and an MDX file's JavaScript blocks. A file
   * that cannot be decoded, a script that does not parse, or one that loads
   * a module it names only at runtime is `unknown`.
   */
  private readImports(file: string): ScriptImports {
    const extension = path.extname(file);
    let content: Buffer | undefined;

    // A path resolution gave is a file nearly always, so it is read without a stat first.
    try {
      content = SCRIPT_EXTENSIONS.includes(extension) || STYLE_EXTENSIONS.includes(extension) || extension === '.mdx' || this.commands.has(file) ? readFileSync(file) : undefined;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'EISDIR'))) {
        throw error;
      }
    }

    const source = content === undefined ? '' : decode(content);

    if (source === undefined) {
      return { specifiers: [], directories: [], unknown: true };
    }

    if (content === undefined) {
      return { specifiers: [], directories: [], unknown: false };
    }

    if (STYLE_EXTENSIONS.includes(extension)) {
      const references = [...source.replace(STYLE_COMMENT, (match, string: string | undefined) => string ?? ' ').matchAll(this.styleReference)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
      return { specifiers: references.filter((reference) => reference !== '' && reference !== 'global' && !STYLE_NON_FILE.test(reference)), directories: [], unknown: false };
    }

    // The JavaScript blocks of an MDX file parse as one module. One that
    // does not parse, such as a block in a code fence, makes it unknown.
    // Frontmatter is no block, though an import may follow it on the next
    // line.
    if (extension === '.mdx') {
      const module = source
        .replace(MDX_FRONTMATTER, '')
        .split(/\r?\n[ \t]*\r?\n/u)
        .filter((block) => MDX_MODULE_BLOCK.test(block))
        .join('\n\n');
      return scriptImports(file, module, this.framework, this.rawTransfer);
    }

    return scriptImports(file, source, this.framework, this.rawTransfer);
  }

  /**
   * Where `reference`, in the stylesheet `stylesheet`, leads. As CSS and
   * Sass read it, a reference is relative to the stylesheet first, a Sass
   * partial (`_name.scss`) included. A URL path names a file the app
   * serves at its root, which counts for every path already, unless it is
   * a stylesheet, whose references are not known. Otherwise a bare
   * reference is an alias or a package, as in a script, and `~` marks a
   * package for a bundler's Sass loader. Every file a reference may name
   * counts.
   */
  private resolveStyle(reference: string, stylesheet: string): Resolution {
    const cleaned = reference.replace(/[?#].*$/su, '');

    if (cleaned.startsWith('/')) {
      return STYLE_EXTENSIONS.includes(path.extname(cleaned)) ? 'unknown' : [];
    }

    const target = path.resolve(path.dirname(stylesheet), cleaned);
    const { dir, base } = path.parse(target);
    const candidates = [target, ...STYLE_EXTENSIONS.map((extension) => `${target}${extension}`), ...['', ...STYLE_EXTENSIONS].map((extension) => path.join(dir, `_${base}${extension}`))];
    const files = candidates.filter((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile() === true);

    if (files.length > 0) {
      return files.filter((found) => !isInstalled(found));
    }

    return PATH_SPECIFIER.test(cleaned) ? 'unknown' : this.resolve(cleaned.replace(/^~/u, ''), stylesheet);
  }

  /**
   * Where `specifier`, imported in `importer`, leads, worked out once per
   * directory for a path, and once per scope for a bare specifier: what
   * else of the importer changes where it leads is the same in it.
   */
  resolve(specifier: string, importer: string): Resolution {
    const resolve = (): Resolution => {
      const found = this.resolveFrom(specifier, importer);
      const aliased = this.aliased(specifier, importer);

      return aliased === undefined || aliased === 'unknown' ? (aliased ?? found) : [...aliased, ...(found === 'unknown' ? [] : found)];
    };

    // While a package maps a specifier, one that maps back to it adds
    // nothing more, so what this finds then may miss files, and is not kept.
    if (this.mapping.size > 0) {
      return resolve();
    }

    const scope = PATH_SPECIFIER.test(specifier.replace(RESOURCE_QUERY, '')) ? path.dirname(importer) : this.scopeOf(importer);

    return memo(memo(this.resolved, scope, () => new Map<string, Resolution>()), specifier, resolve);
  }

  /**
   * Where `specifier`, imported in `importer`, leads: a path, a tsconfig
   * `paths` alias, a workspace package, or a package. Each resolver that
   * may load the importer resolves it, and every file one finds counts,
   * with the files beside it of the same name under another extension, as
   * TypeScript, Node, and the bundlers try extensions in different orders.
   * A workspace package counts with every file it names for the import,
   * whatever the conditions, and one no resolver finds is looked for as
   * Node looks for it. Unknown when none finds one, but for an installed
   * package, which the lockfile stands for, such as one that only exports
   * types or stylesheets.
   */
  private resolveFrom(request: string, importer: string): Resolution {
    const specifier = request.replace(RESOURCE_QUERY, '');

    if (PATH_SPECIFIER.test(specifier)) {
      const directory = path.dirname(importer);
      let target = path.resolve(directory, specifier);

      // A `file:` URL that names no file here, such as one with a host, leads nowhere this follows.
      if (specifier.startsWith('file:')) {
        try {
          target = fileURLToPath(specifier);
        } catch {
          return 'unknown';
        }
      }

      const found = this.base.sync(directory, target).path;

      if (found === undefined) {
        return 'unknown';
      }

      // A bundler loads the file the `browser` map of the package that
      // holds `found` names in its place, by a path relative to the package.
      // So its package.json counts as an import, for the tests that reach
      // `found`, and not among `decisiveFiles`, which count for every test.
      const scope = this.packageScope(found, false, false);
      const browser = scope === undefined ? undefined : this.manifestIn(scope, false)?.browser;
      const swaps = scope === undefined || typeof browser !== 'object' || browser === null ? [] : this.targetFiles(scope, Object.entries(browser).flatMap(([key, value]) => (typeof value === 'string' && RELATIVE_PATH.test(key) && this.base.sync(scope, path.resolve(scope, key)).path === found ? [value] : [])));

      return [...this.withNamesakes(this.entryOf(target, found)), ...swaps, ...(scope === undefined ? [] : [path.join(scope, 'package.json')])];
    }

    if (isBuiltin(specifier) || URL_SCHEME.test(specifier)) {
      return [];
    }

    const name = PACKAGE_NAME.exec(specifier)?.[1] ?? '';
    const resolved = this.familiesOf(importer).flatMap((family) => family.resolve(specifier, importer).path ?? []).filter((file) => !DECLARATION_FILE.test(file));
    const scope = this.packageScope(importer);
    const self = scope !== undefined && this.manifestIn(scope)?.name === name ? scope : undefined;
    const looked = resolved.length > 0 || self !== undefined || NOT_A_PACKAGE.test(name) ? undefined : this.packageDirectory(name, importer);
    const local = resolved.filter((file) => !isInstalled(file));

    // A package e2e runs the test with is no code the test checks: the
    // cache key holds e2e's version.
    if ([...local.map((file) => path.dirname(file)), self, looked].some((directory) => directory !== undefined && isInOwnPackage(directory))) {
      return [];
    }

    const packages = [...new Set([...local.flatMap((file) => this.packageScope(file, true) ?? []), ...[self, looked].filter((directory) => directory !== undefined)])].filter((directory) => !isInstalled(directory) && this.manifestIn(directory)?.name === name);

    const mapped = scope === undefined ? [] : this.scopeTargets(specifier, scope, importer);

    if (mapped === 'unknown') {
      return 'unknown';
    }

    const files = [...this.withNamesakes(local), ...packages.flatMap((directory) => this.packageTargets(specifier, name, directory)), ...mapped];

    if (files.length > 0) {
      return [...new Set(files)];
    }

    return resolved.length > 0 || looked !== undefined ? [] : 'unknown';
  }

  /**
   * `files` that are not installed, each with the files of the same name
   * beside it under another extension a resolver may pick first.
   */
  private withNamesakes(files: readonly string[]): string[] {
    return [...new Set([...new Set(files)].filter((file) => !isInstalled(file)).flatMap((file) => {
      const directory = path.dirname(file);
      const stem = path.basename(file, path.extname(file));
      const names = memo(this.directoryNames, directory, () => (statSync(directory, { throwIfNoEntry: false })?.isDirectory() === true ? readdirSync(directory) : []));

      return [file, ...RESOLVED_EXTENSIONS.map((extension) => `${stem}${extension}`).filter((name) => names.includes(name)).map((name) => path.join(directory, name))];
    }))];
  }

  /**
   * The files the workspace package `name` in `directory` may load for
   * `specifier`: its manifest, and every file its own `exports` entry for
   * the subpath names whatever the conditions, or else the subpath, or its
   * `browser`, `module`, and `main`, with each file its `browser` map may
   * load in place of another.
   */
  private packageTargets(specifier: string, name: string, directory: string): string[] {
    const manifest = this.manifestIn(directory);
    const subpath = `.${specifier.slice(name.length)}`;
    const browser = manifest?.browser;
    const mapped = typeof browser === 'object' && browser !== null ? Object.values(browser).filter((field) => typeof field === 'string') : [];
    let targets: string[];

    if (manifest?.exports === undefined) {
      targets = subpath === '.' ? [manifest?.browser, manifest?.module, manifest?.main].filter((field) => typeof field === 'string') : [subpath];
    } else {
      const entry = exportsEntry(manifest.exports, subpath);
      targets = entry === undefined ? [] : exportTargets(entry.value, entry.star).filter((target) => target.startsWith('./'));
    }

    return [path.join(directory, 'package.json'), ...this.targetFiles(directory, [...targets, ...mapped])];
  }

  /**
   * The files the package at `scope`, which holds `importer`, maps the bare
   * `specifier` to with its `imports` or `browser` field, whatever the
   * conditions. A package it maps to counts as an import of it does, with
   * the bundler's aliases, and unknown when that is not known. One that
   * maps back to a specifier being mapped adds nothing more.
   */
  private scopeTargets(specifier: string, scope: string, importer: string): Resolution {
    const mapped = `${scope}\0${specifier}`;

    if (this.mapping.has(mapped)) {
      return [];
    }

    const manifest = this.manifestIn(scope);
    const entry = specifier.startsWith('#') ? exportsEntry(manifest?.imports, specifier) : undefined;
    const browser = manifest?.browser;
    const swapped = typeof browser === 'object' && browser !== null ? Object.entries(browser).find(([key]) => key === specifier)?.[1] : undefined;
    const targets = [...(entry === undefined ? [] : exportTargets(entry.value, entry.star)), ...(typeof swapped === 'string' ? [swapped] : [])];

    this.mapping.add(mapped);

    const found = targets.map((target) => (RELATIVE_PATH.test(target) ? this.targetFiles(scope, [target]) : this.resolve(target, importer)));
    const files = found.filter((resolution) => resolution !== 'unknown');

    this.mapping.delete(mapped);

    return files.length < found.length ? 'unknown' : files.flat();
  }

  /**
   * `found`, the file the path resolver found for `target`, with the
   * package.json of `target` among `decisiveFiles` when `target` is a
   * folder that holds one: it names the file the folder leads to, and one
   * outside the project is no input otherwise. Each file its `browser`,
   * `module`, and `main` name counts too, as written and as the path
   * resolver finds it: Node loads `main`, and a bundler the first it reads.
   */
  private entryOf(target: string, found: string): string[] {
    if (!found.startsWith(`${target}${path.sep}`)) {
      return [found];
    }

    const manifest = this.manifestIn(target);
    const fields = [manifest?.browser, manifest?.module, manifest?.main].filter((field) => typeof field === 'string');

    return [
      found,
      ...fields.flatMap((field) => {
        const file = path.resolve(target, field);
        return [file, this.base.sync(target, file).path ?? []].flat();
      }),
    ];
  }

  /** Each of `targets`, relative to `directory`, as written and as the path resolver finds it, with its namesakes. */
  private targetFiles(directory: string, targets: readonly string[]): string[] {
    return targets.flatMap((target) => {
      const file = path.resolve(directory, target);
      const found = this.base.sync(directory, file).path;

      return [file, ...(found === undefined ? [] : this.withNamesakes(this.entryOf(file, found)))];
    });
  }

  /**
   * The resolvers that may load `importer`: by the tsconfig nearest it, as
   * TypeScript and Node resolve it, and by the tsconfig of each app that
   * holds it, as its bundler does, or of every app for a file in none, such
   * as one of a workspace package, which any app may bundle. An app's that
   * reads the nearest tsconfig resolves as that one does.
   */
  private familiesOf(importer: string): Family[] {
    const holders = this.framework.appRoots.filter((root) => importer.startsWith(`${root}${path.sep}`));
    const nearest = this.nearestTsconfig(importer)?.tsconfigFilePaths[0];
    const roots = holders.length === 0 ? this.framework.appRoots : holders;

    return [this.family(undefined), ...roots.map((root) => this.family(root)).filter((family) => nearest === undefined || family.configFile !== nearest)];
  }

  /** The resolver of the tsconfig of the app at `root`, or of the one nearest each importer without it, made once. */
  private family(root: string | undefined): Family {
    return memo(this.families, root ?? '', () => {
      const configFile = root === undefined ? undefined : ['tsconfig.json', 'jsconfig.json'].map((name) => path.join(root, name)).find((file) => statSync(file, { throwIfNoEntry: false })?.isFile() === true);
      const resolver = this.base.cloneWithOptions(this.options(PACKAGE_CONDITIONS, root === undefined ? 'auto' : configFile));
      const appTsconfig = root === undefined ? undefined : this.tsconfig(path.join(root, 'index.ts'), resolver);

      return {
        configFile,
        resolver,
        resolve: (specifier, importer) => (root === undefined ? resolver.resolveFileSync(importer, specifier) : resolver.sync(path.dirname(importer), specifier)),
        directories: (specifier, importer) =>
          Object.entries((root === undefined ? this.nearestTsconfig(importer) : appTsconfig)?.tsconfig.compilerOptions.paths ?? {}).flatMap(([pattern, targets]) => {
            const [start = '', end] = pattern.split('*');
            return end === '' && specifier.startsWith(start) ? targets.map((target) => target.replace('*', specifier.slice(start.length))) : [];
          }),
      };
    });
  }

  /** The resolver options of a set of package conditions, by the tsconfig nearest each importer for `auto`, the one at the path `tsconfig`, or none. */
  private options(conditionNames: readonly string[], tsconfig: string | undefined): NapiResolveOptions {
    return {
      conditionNames: [...conditionNames],
      extensions: RESOLVED_EXTENSIONS,
      extensionAlias: EXTENSION_ALIAS,
      mainFields: conditionNames.includes('browser') ? ['browser', 'module', 'main'] : ['module', 'main'],
      ...(tsconfig === undefined ? {} : { tsconfig: tsconfig === 'auto' ? 'auto' : { configFile: tsconfig } }),
    };
  }

  /**
   * The scope of the bare specifiers `importer` imports, as a key: the
   * tsconfig nearest it, the nearest directory above it with node_modules,
   * from which a package lookup walks up, the package that holds it, and
   * the apps that hold it, whose tsconfigs and aliases resolve it.
   */
  private scopeOf(importer: string): string {
    return memo(this.scopes, path.dirname(importer), () => JSON.stringify([this.nearestTsconfig(importer)?.tsconfigFilePaths[0] ?? null, this.modulesDirectory(path.dirname(importer)) ?? null, this.packageScope(importer) ?? null, this.framework.appRoots.filter((root) => importer.startsWith(`${root}${path.sep}`))]));
  }

  /** The tsconfig nearest `file`, read once per directory. */
  private nearestTsconfig(file: string): TsconfigResult | null {
    return memo(this.nearestTsconfigs, path.dirname(file), () => this.tsconfig(file, this.family(undefined).resolver));
  }

  /**
   * The tsconfig `resolver` resolves `file` by, or null without one, with
   * each file it extends counted among `decisiveFiles`. One that does not
   * parse is none here, and fails each resolution by it.
   */
  private tsconfig(file: string, resolver: ResolverFactory): TsconfigResult | null {
    let found: TsconfigResult | null;

    try {
      found = resolver.findTsconfigSync(file) ?? null;
    } catch {
      found = null;
    }

    // Most directories share the same few tsconfigs.
    for (const read of found?.tsconfigFilePaths ?? []) {
      if (!this.tsconfigsRead.has(read)) {
        this.tsconfigsRead.add(read);
        this.decisive.add(realpathSync.native(read));
      }
    }

    return found;
  }

  /** The real directory of the package `name` in the nearest node_modules directory above `importer` that holds it, or undefined when none does. */
  private packageDirectory(name: string, importer: string): string | undefined {
    for (let directory = path.dirname(importer); ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, 'node_modules', name);
      const found = memo(this.packageDirectories, candidate, () => (statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true ? realpathSync.native(candidate) : null)) ?? undefined;

      if (found !== undefined) {
        return found;
      }

      if (path.dirname(directory) === directory) {
        return undefined;
      }
    }
  }

  /** The nearest directory at or above `directory` that holds a node_modules directory, looked up once per directory, or undefined when none does. */
  private modulesDirectory(directory: string): string | undefined {
    const parent = path.dirname(directory);
    return memo(this.modulesDirectories, directory, () => (statSync(path.join(directory, 'node_modules'), { throwIfNoEntry: false })?.isDirectory() === true ? directory : parent === directory ? null : (this.modulesDirectory(parent) ?? null))) ?? undefined;
  }

  /**
   * The directory of the nearest package.json at or above `file`'s
   * directory, whose `name` a self-reference uses, or, when `named`, of the
   * nearest one with a name, past one that only marks a build's module
   * type, as `build/esm/package.json` does. Each package.json read counts
   * among `decisiveFiles` unless `decisive` is false.
   */
  private packageScope(file: string, named = false, decisive = true): string | undefined {
    for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
      const manifest = this.manifestIn(directory, decisive);

      if (manifest !== null && (!named || manifest.name !== undefined)) {
        return directory;
      }

      if (path.dirname(directory) === directory) {
        return undefined;
      }
    }
  }

  /** The package.json in `directory`, or null when there is none, counted among `decisiveFiles` unless `decisive` is false. */
  private manifestIn(directory: string, decisive = true): PackageManifest | null {
    const file = path.join(directory, 'package.json');
    const content = memo(this.manifestContents, directory, () => (statSync(file, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(file) : null));

    if (content === null) {
      return null;
    }

    if (decisive) {
      this.decisive.add(file);
    }

    return memo(this.manifests, directory, () => JSON.parse(decode(content) ?? '') ?? null);
  }
}
