/** Compile-time assertions for held keys: `context.keyboard.down` and `up` take a key name. */
import type { BrowserMembers } from '../../src/index.ts';

declare const browser: BrowserMembers;
void (browser.keyboard.down('Shift') satisfies Promise<void>);
void (browser.keyboard.up('Shift') satisfies Promise<void>);
// @ts-expect-error key names must be strings
void browser.keyboard.down(42);
