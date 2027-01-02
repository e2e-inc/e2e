import { EngineError } from '@e2e-dev/core/engine';
import type { ProjectedNode } from './nodes.ts';
import type { MobilePlatform } from './options.ts';
import { parseChain, type SelectorChain } from './selector-chain.ts';

export type CompiledSelector = (entries: readonly ProjectedNode[]) => ProjectedNode[];

const SELECTOR_CACHE_LIMIT = 256;
const selectorCache = new Map<string, SelectorChain>();

export function compileSelector(raw: string, platform: MobilePlatform): CompiledSelector {
  const chain = parsed(raw);
  return (entries) => chain(entries, platform);
}

function parsed(raw: string): SelectorChain {
  const cached = selectorCache.get(raw);
  if (cached !== undefined) return cached;
  let chain: SelectorChain;
  try {
    chain = parseChain(raw);
  } catch (cause) {
    throw new EngineError('ENGINE_FAILURE', `invalid selector ${JSON.stringify(raw)}: ${(cause as Error).message}`, { retryable: false, cause });
  }
  if (selectorCache.size >= SELECTOR_CACHE_LIMIT) {
    const oldest = selectorCache.keys().next().value;
    if (oldest !== undefined) selectorCache.delete(oldest);
  }
  selectorCache.set(raw, chain);
  return chain;
}
