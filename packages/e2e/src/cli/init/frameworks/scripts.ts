import type { FrameworkManifest } from '../frameworks.ts';

export const DEV_SCRIPT = 'dev';

export function declares(manifest: FrameworkManifest, name: string): boolean {
  return manifest.dependencies?.[name] !== undefined || manifest.devDependencies?.[name] !== undefined;
}

const RUNNERS = new Set(['concurrently', 'sh', 'bash']);

export function commandsOf(script: string): string[][] {
  return script.split(/&&|\|\||[;&|]/u).map(words);
}

function words(command: string): string[] {
  return command.split(/\s+/u).map((word) => word.replace(/^["']|["']$/gu, '')).filter((word) => word !== '');
}

export function fixedPort(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) return undefined;
  const port = Number(value);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

export interface LaunchedCommand {
  words: string[];
  prefersScript: boolean;
}

export function launchedCommands(script: string): LaunchedCommand[] {
  const commands: LaunchedCommand[] = [];
  for (const part of script.split(/&&|\|\||[;&|]/u)) {
    const outer: string[] = [];
    for (const match of part.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)) {
      const quoted = match[1] ?? match[2];
      if (quoted === undefined) outer.push(match[3] ?? '');
      else if (launchesQuotedText(outer)) commands.push(launched(quoted.split(/\s+/u).filter((word) => word !== '')));
      else outer.push(quoted);
    }
    commands.push(launched(outer));
  }
  return commands.filter((command) => command.words.length > 0);
}

export function launchesQuotedText(command: string[]): boolean {
  return RUNNERS.has(launched(command).words[0] ?? '');
}

function launched(command: string[]): LaunchedCommand {
  let start = 0;
  let prefersScript = false;
  for (;;) {
    const word = command[start];
    const wrapper = word === 'npx' || word === 'bunx' || word === 'bun' || word === '--bun' || word === 'yarn' || word === 'cross-env';
    const bunRun = word === 'run' && (command[start - 1] === 'bun' || command[start - 1] === '--bun');
    if (word === 'bun' || word === 'yarn') prefersScript = true;
    else if (wrapper && word !== '--bun') prefersScript = false;
    if (wrapper || bunRun || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word ?? '')) start += 1;
    else if ((word === 'pnpm' || word === 'npm') && command[start + 1] === 'exec') start += 2;
    else return { words: command.slice(start), prefersScript };
  }
}
