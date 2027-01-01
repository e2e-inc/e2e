import type { JSONSchema7 } from 'json-schema';
import { z } from 'zod';
import type { ToolContract } from './tool-contract-validate.ts';

export type { ToolContract } from './tool-contract-validate.ts';

export const ToolContractSchema = z.object({
  name: z.string(),
  description: z.string(),
  signature: z.string(),
  readOnly: z.boolean(),
  project: z.boolean(),
  inputSchema: z.custom<JSONSchema7>((value) => typeof value === 'object' && value !== null && !Array.isArray(value)),
}) satisfies z.ZodType<ToolContract>;
