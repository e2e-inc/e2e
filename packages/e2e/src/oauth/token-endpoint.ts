import { USER_AGENT } from '@e2e-dev/core/lib/internal/client-identity';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { OAuthError, describeResponse, looseRecord, optString, readJsonBody, type OAuthErrorCode } from './errors.ts';

export interface TokenResponse {
  readonly access_token: string;
  readonly refresh_token?: string | undefined;
  readonly id_token?: string | undefined;
  readonly expires_in?: unknown;
  readonly [key: string]: unknown;
}

export function parseTokens(body: unknown): TokenResponse | undefined {
  if (!isPlainObject(body)) return undefined;
  const accessToken = body['access_token'];
  if (typeof accessToken !== 'string' || accessToken.length === 0) return undefined;
  const out = looseRecord(body);
  const refreshToken = optString(body['refresh_token']);
  const idToken = optString(body['id_token']);
  if (refreshToken === undefined) delete out['refresh_token'];
  else out['refresh_token'] = refreshToken;
  if (idToken === undefined) delete out['id_token'];
  else out['id_token'] = idToken;
  out['access_token'] = accessToken;
  return out as TokenResponse;
}

export async function postCredential(url: string, contentType: string, body: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': contentType, accept: 'application/json', 'user-agent': USER_AGENT },
    body,
    redirect: 'manual',
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new OAuthError('FLOW_FAILED', `${new URL(url).origin} answered a token request with a redirect (${response.status}), which was not followed`);
  }
  return response;
}

export function postForm(url: string, params: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  return postCredential(url, 'application/x-www-form-urlencoded', new URLSearchParams(params).toString(), signal);
}

export async function requestTokens(
  vendor: string,
  url: string,
  params: Record<string, string>,
  rejected: OAuthErrorCode = 'FLOW_FAILED',
  signal?: AbortSignal,
): Promise<TokenResponse> {
  const response = await postForm(url, params, signal);
  if (!response.ok) {
    const code = response.status === 400 || response.status === 401 ? rejected : 'FLOW_FAILED';
    throw new OAuthError(code, `${vendor} token request failed (${await describeResponse(response)})`);
  }
  return readJsonBody(response, parseTokens, `the ${vendor} token response`, 'is missing access_token');
}

export function positiveSeconds(value: unknown, fallback: number): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
}

export function expiryFrom(expiresIn: unknown, now: number = Date.now()): number {
  const expiry = now + positiveSeconds(expiresIn, 3600) * 1000;
  return Number.isFinite(expiry) ? expiry : now + 3600 * 1000;
}
