import type { JSONSchema7 } from 'json-schema';

export interface ToolContract {
  readonly name: string;
  readonly description: string;
  readonly signature: string;
  readonly readOnly: boolean;
  readonly project: boolean;
  readonly inputSchema: JSONSchema7;
}

export function parseToolContract(value: unknown): ToolContract | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = record['name'];
  const description = record['description'];
  const signature = record['signature'];
  const readOnly = record['readOnly'];
  const project = record['project'];
  const inputSchema = record['inputSchema'];
  if (typeof name !== 'string' || typeof description !== 'string' || typeof signature !== 'string') return undefined;
  if (typeof readOnly !== 'boolean' || typeof project !== 'boolean') return undefined;
  if (typeof inputSchema !== 'object' || inputSchema === null || Array.isArray(inputSchema)) return undefined;
  return {
    name,
    description,
    signature,
    readOnly,
    project,
    inputSchema,
  };
}
