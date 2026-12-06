// TEMPORARY (PR 2719 flake hunt): times how long the crashed window takes to say so, in the test file given.
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const source = readFileSync(file, 'utf8');
const old = "    const crashed = await failure(screen.getByRole('heading', 'Controls').waitFor({ timeout: 1000 }));";
if (!source.includes(old)) throw new Error('crash test line not found');
const timed = [
  '    const dbgStarted = Date.now();',
  "    const crashed = await failure(screen.getByRole('heading', 'Controls').waitFor({ timeout: Number(process.env.E2E_DBG_TIMEOUT ?? 1000) }));",
  "    (await import('node:fs')).appendFileSync(process.env.E2E_DBG_OUT ?? '/dev/null', `${Date.now() - dbgStarted} ms ${(crashed as { code?: string }).code}\\n`);",
].join('\n');
writeFileSync(file, source.replace(old, timed));
