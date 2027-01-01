import { test as register } from '../collect/registry.ts';
import { createFuzzTest } from '../fuzz/run.ts';
import type { FuzzOptions } from '../fuzz/types.ts';
import type { TestCase } from '../types/test.ts';

export type { FuzzOptions } from '../fuzz/types.ts';

export const test = {
  fuzz(title: string, options: FuzzOptions): TestCase {
    const { body, timeout } = createFuzzTest(title, options);
    return register(title, { platforms: ['web'], retries: 0, failOnAppError: false, timeout }, body);
  },
};

export { fuzzHooks } from '../fuzz/source.ts';
