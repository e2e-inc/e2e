/** Compile-time assertions for `context.metadata.browser` and `context.metadata.version`. */
import type { BrowserMembers, BrowserName, WebMetadata } from '../../src/index.ts';

declare const metadata: WebMetadata;
const name: BrowserName = metadata.browser;
const version: string = metadata.version;
void name;
void version;
if (metadata.browser === 'firefox') void metadata.version.split('.');

// @ts-expect-error a brand is not an engine name.
if (metadata.browser === 'chrome') void 0;
// @ts-expect-error the identity is read-only.
metadata.browser = 'webkit';
// @ts-expect-error the identity is read-only.
metadata.version = '1.0';
// @ts-expect-error the version is a property, not a method.
void metadata.version();

declare const members: BrowserMembers;
// @ts-expect-error the browser's identity is `context.metadata`, not a member
void members.name;
