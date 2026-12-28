export function invalid<T>(value: unknown): T {
  return value as T;
}
