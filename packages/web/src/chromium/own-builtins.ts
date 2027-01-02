const CAPITALIZED_NAME = /(?<![\w$])[A-Z][\w$]*/g;
const MAX_CACHED_SOURCES = 256;
const wrappedCache = new Map<string, string>();

export function withOwnBuiltins(source: string): string {
  const cached = wrappedCache.get(source);
  if (cached !== undefined) return cached;
  const names = [...new Set(source.match(CAPITALIZED_NAME))];
  const wrapped = `((${names.join(', ')}) => (${source}))(${names.map((name) => `globalThis.${name}`).join(', ')})`;
  if (wrappedCache.size >= MAX_CACHED_SOURCES) wrappedCache.clear();
  wrappedCache.set(source, wrapped);
  return wrapped;
}
