import type { z } from 'zod';
import { codedMessage } from '@e2e-dev/core/lib/internal/errors';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';

export type McpContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

export interface McpToolResult {
  readonly content: McpContent[];
  readonly isError?: boolean;
  [key: string]: unknown;
}

export interface McpToolCallExtra {
  readonly signal: AbortSignal;
}

export interface McpToolSpec<Shape extends z.ZodRawShape = z.ZodRawShape> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject<Shape>;
  readonly readOnly: boolean;
  readonly openWorld: boolean;
  call(args: z.infer<z.ZodObject<Shape>>, extra: McpToolCallExtra): Promise<McpToolResult>;
}

export function defineMcpTool<Shape extends z.ZodRawShape>(spec: McpToolSpec<Shape>): McpToolSpec<Shape> {
  return spec;
}

export function textResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }] };
}

export function errorResult(cause: unknown): McpToolResult {
  return { content: [{ type: 'text', text: codedMessage(cause) }], isError: true };
}

const SAFE_IMAGE_MIME = /^image\/[a-z0-9][a-z0-9.+-]*$/;

function normalizeImageMimeType(mimeType: string, redact?: (text: string) => string): string {
  const base = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  const normalized = base === 'image/jpg' ? 'image/jpeg' : base;
  if (!SAFE_IMAGE_MIME.test(normalized)) return 'application/octet-stream';
  if (redact !== undefined && redact(normalized) !== normalized) return 'application/octet-stream';
  return normalized;
}

export function redactResult(result: McpToolResult, redact: (text: string) => string): McpToolResult {
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === 'text'
        ? { type: 'text', text: redact(part.text) }
        : { type: 'image', data: part.data, mimeType: normalizeImageMimeType(part.mimeType, redact) },
    ),
  };
}

export function redacting(spec: McpToolSpec): McpToolSpec {
  return {
    ...spec,
    call: async (args, extra) => {
      let result: McpToolResult;
      try {
        result = await spec.call(args, extra);
      } catch (cause) {
        result = errorResult(cause);
      }
      return redactResult(result, redactError);
    },
  };
}
