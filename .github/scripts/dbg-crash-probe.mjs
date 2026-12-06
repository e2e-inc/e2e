// TEMPORARY (PR 2719 flake hunt): times how long the main process takes to see the renderer crashed, in the test file given.
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2];
const source = readFileSync(file, 'utf8');
const crash = "    await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer());";
const old = "    const crashed = await failure(screen.getByRole('heading', 'Controls').waitFor({ timeout: 1000 }));";
if (!source.includes(old) || !source.includes(crash)) throw new Error('crash test lines not found');
const reader = [
  '    if (process.env.E2E_DBG_READER !== undefined) {',
  '      const { readSemanticsFunction } = (await import(process.env.E2E_DBG_READER)) as { readSemanticsFunction: (...args: never[]) => unknown };',
  "      const count = await electron.evaluate(({ BrowserWindow }, code) => BrowserWindow.getAllWindows()[0]?.webContents.executeJavaScript(code), `(${readSemanticsFunction.toString()})(document.documentElement, { mode: 'tree' }).nodes.length`);",
  "      (await import('node:fs')).appendFileSync(process.env.E2E_DBG_OUT ?? '/dev/null', `reader ran in the page (${count} nodes), `);",
  '    }',
  crash,
].join('\n');
const timed = [
  '    const dbgStarted = Date.now();',
  '    while (Date.now() - dbgStarted < 5000 && !(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.isCrashed()))) await new Promise((resolve) => setTimeout(resolve, 10));',
  "    (await import('node:fs')).appendFileSync(process.env.E2E_DBG_OUT ?? '/dev/null', `isCrashed after ${Date.now() - dbgStarted} ms\\n`);",
  old,
].join('\n');
writeFileSync(file, source.replace(crash, reader).replace(old, timed));
