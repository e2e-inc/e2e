import type { Detection, Framework, FrameworkManifest, ProductionScripts } from '../frameworks.ts';
import { commandsOf, declares, DEV_SCRIPT, fixedPort, launchesQuotedText } from './scripts.ts';

const NAME = 'Next.js';
const DOCS = '/frameworks/nextjs';
const DEFAULT_PORT = 3000;
const BUILD_SCRIPT = 'build';
const START_SCRIPT = 'start';
const PORT_FLAGS = new Set(['--port', '-p']);
const HTTPS_FLAG = '--experimental-https';
const RUNNER_FLAGS = new Set(['--yes', '-y', '--']);
const NON_DEV_COMMANDS = new Set(['build', START_SCRIPT, 'export', 'lint', 'info', 'telemetry', 'typegen', 'experimental-test', 'experimental-analyze']);
const SHELL_BUILTINS = new Set(['echo', 'printf', 'cd']);
const NEXT_BINARY = /(?:^|\/)next(?:@.+|\.cmd)?$/u;
const PART = /"([^"]*)"|'([^']*)'|[^"']+/gu;
const COMMAND = /(?:"[^"]*"|'[^']*'|[^"'&|;])+/gu;
const CONCURRENTLY_ARGS = /(?<=(?:^|\s)concurrently\s).*/u;
const QUOTED_ARG = /((?:-n|--names)[\s=]+)?("[^"]*"|'[^']*')/gu;

export const nextjs: Framework = {
  claims: (manifest) => declares(manifest, 'next'),

  detect({ manifest }): Detection {
    const scripts = manifest.scripts ?? {};
    const dev = scripts[DEV_SCRIPT];
    if (dev === undefined) {
      return { kind: 'unsupported', framework: NAME, docs: DOCS, reason: `package.json has no ${DEV_SCRIPT} script` };
    }
    const server = nextServer(dev, DEV_SCRIPT);
    const https = server?.https === true;
    const port = https ? server.port : scriptPort(dev);
    const manualDevUrl = https ? `https://localhost:${port ?? DEFAULT_PORT}` : undefined;
    const start = scripts[START_SCRIPT];
    const production = port !== undefined && scripts[BUILD_SCRIPT] !== undefined && start !== undefined
      && (https ? productionPort(start) : scriptPort(start)) === port;
    if (manualDevUrl !== undefined && !production) {
      return {
        kind: 'unsupported',
        framework: NAME,
        docs: DOCS,
        reason: `the ${DEV_SCRIPT} script serves the app over HTTPS`,
        url: manualDevUrl,
      };
    }
    if (port === undefined) {
      return { kind: 'unsupported', framework: NAME, docs: DOCS, reason: `init cannot read a fixed port from the ${DEV_SCRIPT} script` };
    }
    return {
      kind: 'app',
      framework: NAME,
      docs: DOCS,
      url: `http://localhost:${port}`,
      dev: DEV_SCRIPT,
      ...(manualDevUrl === undefined ? {} : { manualDevUrl }),
      ...(production ? { production: { build: BUILD_SCRIPT, start: START_SCRIPT } } : {}),
    };
  },

  productionScripts(manifest: FrameworkManifest): ProductionScripts | undefined {
    const scripts = manifest.scripts ?? {};
    return scripts[BUILD_SCRIPT] === undefined || scripts[START_SCRIPT] === undefined ? undefined : { build: BUILD_SCRIPT, start: START_SCRIPT };
  },
};

function nextServer(script: string, mode: typeof DEV_SCRIPT | typeof START_SCRIPT) {
  let externalPort = false;
  for (const command of nestedCommands(script)) {
    const binary = command.findIndex((word) => NEXT_BINARY.test(word));
    const verb = command[binary + 1];
    const implicitDev = mode === DEV_SCRIPT && !NON_DEV_COMMANDS.has(verb ?? '');
    if (binary !== -1 && (verb === mode || implicitDev)) {
      const port = externalPort && portSetting(command) === undefined ? undefined : commandPort(command);
      return { https: command.includes(HTTPS_FLAG), port };
    }
    if ((command[0] === 'export' || command[0] === 'set') && portSetting(command) !== undefined) externalPort = true;
  }
  return undefined;
}

function productionPort(script: string): number | undefined {
  const server = nextServer(script, START_SCRIPT);
  return server === undefined ? scriptPort(script) : server.port;
}

function nestedCommands(script: string): string[][] {
  return (script.match(COMMAND) ?? []).flatMap((command) => {
    const nested: string[] = [];
    let outer = '';
    for (const [part, double, single] of command.matchAll(PART)) {
      const quoted = double ?? single;
      const spaced = quoted !== undefined && /\s/u.test(quoted);
      if (spaced && launchesQuotedText(words(outer).filter((word) => !RUNNER_FLAGS.has(word)))) nested.push(quoted);
      outer += spaced ? ' ' : quoted ?? part;
    }
    const own = words(outer.replace(/(?:^|\s)#.*$/u, ''));
    if (SHELL_BUILTINS.has(own[0] ?? '')) return [];
    const port = own.filter((word) => word.startsWith('PORT='));
    return [...nested.flatMap(nestedCommands).map((inner) => [...inner, ...port]), own];
  });
}

function words(command: string): string[] {
  return command.match(/[^()\s]+/gu) ?? [];
}

function portSetting(tokens: readonly string[]): string | undefined {
  let variable: string | undefined;
  for (const [index, token] of tokens.entries()) {
    const flag = PORT_FLAGS.has(token)
      ? tokens[index + 1] ?? ''
      : /^--port=(.*)$/u.exec(token)?.[1] ?? /^-p(\d.*)$/u.exec(token)?.[1];
    if (flag !== undefined) return flag;
    variable ??= /^PORT=(.*)$/u.exec(token)?.[1];
  }
  return variable;
}

function runsNext(script: string): boolean {
  return commandsOf(script).some((command) => command.includes('next'));
}

function withoutSiblings(script: string): string {
  return script.replace(CONCURRENTLY_ARGS, (args) => {
    let found = false;
    const kept = args.replace(QUOTED_ARG, (text, names: string | undefined, command: string) => {
      const next = names === undefined && runsNext(command);
      found ||= next;
      return next ? text : '';
    });
    return found ? kept : args;
  });
}

function scriptPort(script: string): number | undefined {
  const commands = commandsOf(withoutSiblings(script));
  const server = commands.findIndex((command) => command.includes('next'));
  if (server !== -1 && commands.some((command, index) => index !== server && portSetting(command) !== undefined)) return undefined;
  return commandPort(server === -1 ? commands.flat() : commands[server] ?? []);
}

function commandPort(command: readonly string[]): number | undefined {
  const value = portSetting(command);
  return value === undefined ? DEFAULT_PORT : fixedPort(value);
}
