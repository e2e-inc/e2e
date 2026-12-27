import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function requireRelative(metaUrl: string, relativeStem: string): unknown {
  const js = fileURLToPath(new URL(`${relativeStem}.js`, metaUrl));
  if (existsSync(js)) return createRequire(metaUrl)(js);
  const distJs = js.replace(`${path.sep}src${path.sep}`, `${path.sep}dist${path.sep}`);
  if (existsSync(distJs)) return createRequire(metaUrl)(distJs);
  return createRequire(metaUrl)(fileURLToPath(new URL(`${relativeStem}.ts`, metaUrl)));
}
