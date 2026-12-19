import { describe, it } from 'node:test';
import { RuleTester } from 'oxlint/plugins-dev';
import { noTestSleep } from './no-test-sleep.ts';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } });
const sleep = { messageId: 'sleep' };

tester.run('e2e/no-test-sleep', noTestSleep, {
  valid: [
    'await new Promise((resolve) => setTimeout(resolve, 0));',
    'await new Promise((resolve) => setTimeout(resolve));',
    'await new Promise((resolve) => setImmediate(resolve));',
    'await new Promise((resolve) => queueMicrotask(resolve));',
    'await new Promise((resolve) => server.close(resolve));',
    'await new Promise((resolve) => { emitter.once("ready", resolve); });',
    'await new Promise((_resolve, reject) => setTimeout(() => reject(new Error("timed out")), 100));',
    'await new Promise((resolve) => setTimeout(() => console.log("tick"), 100));',
    'await new Promise((resolve) => setTimeout(other, 100));',
    'await new Promise(() => setTimeout(done, 100));',
    'await vi.waitFor(() => expect(calls).toBe(1));',
    'setTimeout(callback, 100);',
    'const timer = setTimeout(() => controller.abort(), 100);',
  ],
  invalid: [
    { code: 'await new Promise((resolve) => setTimeout(resolve, 200));', errors: [sleep] },
    { code: 'await new Promise((r) => setTimeout(r, ms));', errors: [sleep] },
    { code: 'await new Promise<void>((resolve) => { setTimeout(resolve, 50); });', errors: [sleep] },
    { code: 'await new Promise(function (resolve) { setTimeout(resolve, 50); });', errors: [sleep] },
    { code: 'await new Promise((resolve) => globalThis.setTimeout(resolve, 50));', errors: [sleep] },
    { code: 'await page.evaluate(() => new Promise((resolve) => window.setTimeout(resolve, 50)));', errors: [sleep] },
    { code: 'await new Promise((resolve) => setTimeout(resolve, 100, "value"));', errors: [sleep] },
    { code: 'await new Promise((resolve) => setTimeout(() => resolve("done"), 100));', errors: [sleep] },
    { code: 'await new Promise((resolve) => setTimeout(() => { resolve(); }, 100));', errors: [sleep] },
    { code: 'await new Promise((resolve) => setTimeout(function () { resolve(1); }, 100));', errors: [sleep] },
    { code: 'await new Promise((resolve) => setTimeout(resolve, 100).unref());', errors: [sleep] },
    { code: 'await new Promise((resolve) => { timer = setTimeout(() => resolve(false), 500); });', errors: [sleep] },
    { code: 'const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));', errors: [sleep] },
  ],
});
