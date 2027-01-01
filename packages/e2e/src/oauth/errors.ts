import { sanitizeText } from '@e2e-dev/core/lib/internal/errors';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';

export type OAuthErrorCode =
  | 'NOT_LOGGED_IN'
  | 'LOGIN_REQUIRED'
  | 'FLOW_FAILED'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'MISCONFIGURED';

export class OAuthError extends Error {
  override readonly name = 'OAuthError';
  constructor(
    readonly code: OAuthErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

type JsonParser<T> = (value: unknown) => T | undefined;

export function optString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function looseRecord(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__') continue;
    out[key] = entry;
  }
  return out;
}

function parseErrorDetail(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const desc = optString(value['error_description']);
  if (desc !== undefined) return desc;
  const error = value['error'];
  if (isPlainObject(error)) {
    const nested = optString(error['message']);
    if (nested !== undefined) return nested;
  }
  const message = optString(value['message']);
  if (message !== undefined) return message;
  return optString(error);
}

export function vendorText(text: string): string {
  return sanitizeText(processSecrets.redact(text)).slice(0, 200);
}

export async function describeResponse(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  if (text === '') return vendorText(`${response.status} ${response.statusText}`.trim());
  try {
    const raw: unknown = JSON.parse(text);
    const detail = parseErrorDetail(raw);
    return `${response.status}: ${vendorText(detail ?? text)}`;
  } catch {
    return `${response.status}: ${vendorText(text)}`;
  }
}

export async function readJsonBody<T>(
  source: Pick<Response, 'text'>,
  parse: JsonParser<T>,
  subject: string,
  invalid = 'is malformed',
): Promise<T> {
  const text = await source.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new OAuthError('FLOW_FAILED', `${subject} is not JSON`, { cause });
  }
  const result = parse(value);
  if (result === undefined) throw new OAuthError('FLOW_FAILED', `${subject} ${invalid}`);
  return result;
}
