import { z } from 'zod';
import type { FactoryRefValue, OpenSessionOptions } from './open-options-validate.ts';

export { validateOpenSessionOptions, type OpenSessionOptions } from './open-options-validate.ts';

const FactoryRefSchema: z.ZodType<FactoryRefValue> = z
  .object({
    package: z.string().min(1).describe('The package, with a subpath when the factory lives on one: @e2e-dev/testmu/web'),
    export: z.string().min(1).optional().describe('The export to call; default: the default export'),
    options: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('What the factory is called with, as in an e2e.config.ts'),
  })
  .strict();

export const OpenSessionArgsSchema = z
  .object({
    attach: z.string().min(1).optional().describe('The ID from a pause header; excludes every other argument'),
    target: z.string().min(1).optional().describe('Target name from the config; required when the config declares several'),
    config: z.string().min(1).optional().describe("Path to an e2e config file, absolute or relative to the server's working directory; default: the nearest e2e.config.ts, .mts, .js, or .mjs"),
    headed: z
      .boolean()
      .optional()
      .describe('Show the browser or simulator; pass true when the user wants to watch. Default: headless, unless the server was started with --headed'),
    path: z
      .string()
      .min(1)
      .optional()
      .describe('The page to open instead of the app\'s root: "/settings/members", against the app URL, or on a device against its linkBase'),
    test: z
      .string()
      .min(1)
      .optional()
      .describe('One test to run first, named as npx e2e run takes it: tests/checkout.e2e.ts:12 (the line of its test( call, not a failing line inside it), or a file or name that selects one test. afterEach hooks and fixture teardown run at close_session. To rerun an edited test, close_session and open_session with test again'),
    engine: z
      .union([z.string().min(1), FactoryRefSchema])
      .optional()
      .describe(
        'Only where the project has no config file: the engine to open on, with the app under test in its options: {package: "@e2e-dev/web", options: {app: {url: "http://localhost:3000"}}}. @e2e-dev/web needs app.url; @e2e-dev/mobile and @e2e-dev/desktop need app.bundleId or app.appPath, an appPath relative to the server\'s working directory. A bare package name calls its default export with no options (custom engines only; first-party engines require app). An option of this same shape is called first and replaced by its result, which is how an engine gets a device or browser provider: {package: "@e2e-dev/mobile", options: {platform: "ios", app: {bundleId: "com.example.app"}, device: {package: "@e2e-dev/limrun", export: "limrun", options: {region: "eu"}}}}. Excludes target, config, and test',
      ),
  })
  .strict() satisfies z.ZodType<Omit<OpenSessionOptions, 'cwd'>>;
