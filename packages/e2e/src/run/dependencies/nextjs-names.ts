/**
 * The names of the modules beside a Next.js app's router directories that
 * run for a request, which both the runner and the analysis look for. It
 * imports nothing, so the runner loads no part of the analysis with it.
 */

/** The middleware file's names, Next.js 16's first, with a page extension. */
export const MIDDLEWARE_NAMES = ['proxy', 'middleware'];

/**
 * Files beside the router directories that run for every request, named
 * with a page extension, and the MDX components every MDX page renders
 * with, which `@next/mdx` loads by an alias.
 */
export const SHARED_MODULES = ['instrumentation', 'instrumentation-client', 'mdx-components'];
