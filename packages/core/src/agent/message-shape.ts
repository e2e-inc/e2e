import type { ModelMessage } from 'ai';
import { sha256Hex } from '../internal/ids.ts';

const PROVIDER_KEYS = new Set(['providerOptions', 'providerMetadata']);

export function shapeOf(message: ModelMessage): string {
  const json = JSON.stringify(message, function (this: Record<string, unknown>, key: string, value: unknown) {
    if (PROVIDER_KEYS.has(key)) return undefined;
    const raw = this[key];
    if (raw instanceof ArrayBuffer) return `<bytes ${sha256Hex(new Uint8Array(raw))}>`;
    return raw instanceof Uint8Array ? `<bytes ${sha256Hex(raw)}>` : value;
  });
  return sha256Hex(json);
}
