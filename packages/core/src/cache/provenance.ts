import { isPlainObject } from '../internal/options.ts';

/** The configured model identity attached to a recording. */
export interface RecordedModel {
  readonly provider: string;
  readonly model: string;
}

export const KEY_CONTEXT_FIELDS = [
  'cacheSchema',
  'policyVersion',
  'project',
  'platform',
  'engineName',
  'appIdentity',
  'agentContextDigest',
] as const;

export type KeyContext = {
  readonly [Field in (typeof KEY_CONTEXT_FIELDS)[number]]: string;
};

const FINGERPRINT = /^[a-f0-9]{8}$/u;

export function readKeyContext(value: unknown): KeyContext | undefined {
  if (!isPlainObject(value)) return undefined;
  const fields = KEY_CONTEXT_FIELDS.map((field) => [field, value[field]] as const);
  if (fields.some(([, digest]) => typeof digest !== 'string' || !FINGERPRINT.test(digest))) return undefined;
  return Object.fromEntries(fields) as KeyContext;
}
