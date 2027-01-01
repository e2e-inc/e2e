import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { rfc8628Flow } from '../device-code.ts';
import { OAuthError, describeResponse, readJsonBody } from '../errors.ts';
import { decodeJwtPayload } from '../jwt.ts';
import { expiryFrom, requestTokens, type TokenResponse } from '../token-endpoint.ts';
import type { FetchFunction, OAuthCredentials, OAuthProvider, SubscriptionModel } from '../types.ts';

const CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
const ISSUER = 'https://auth.x.ai';
const SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const MODELS_URL = 'https://api.x.ai/v1/language-models';

export interface XaiProviderOptions {
  readonly referrer?: string;
  readonly issuer?: string;
  readonly modelsUrl?: string;
}

export function createXaiProvider(options: XaiProviderOptions = {}): OAuthProvider<OAuthCredentials, Record<string, never>> {
  const issuer = options.issuer ?? ISSUER;
  const referrer = options.referrer ?? 'e2e';
  const modelsUrl = options.modelsUrl ?? MODELS_URL;
  return {
    id: 'spacexsi',
    name: 'SpaceXSI',
    async login(callbacks) {
      const tokens = await rfc8628Flow({
        vendor: 'SpaceXSI',
        deviceCodeUrl: `${issuer}/oauth2/device/code`,
        tokenUrl: `${issuer}/oauth2/token`,
        clientId: CLIENT_ID,
        request: { scope: SCOPE, referrer },
        callbacks,
      });
      return toCredentials(tokens, '');
    },
    async refresh(credentials) {
      const tokens = await requestTokens(
        'SpaceXSI',
        `${issuer}/oauth2/token`,
        { grant_type: 'refresh_token', refresh_token: credentials.refresh, client_id: CLIENT_ID },
        'LOGIN_REQUIRED',
      );
      return toCredentials(tokens, credentials.refresh);
    },
    models(fetch) {
      return listXaiModels(fetch, modelsUrl);
    },
  };
}

interface XaiModel {
  readonly id: string;
  readonly aliases?: readonly unknown[] | undefined;
  readonly input_modalities?: readonly unknown[] | undefined;
}

function parseXaiModel(value: unknown): XaiModel | undefined {
  if (!isPlainObject(value)) return undefined;
  const id = value['id'];
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return {
    id,
    aliases: Array.isArray(value['aliases']) ? value['aliases'] : undefined,
    input_modalities: Array.isArray(value['input_modalities']) ? value['input_modalities'] : undefined,
  };
}

function parseXaiModelList(value: unknown): XaiModel[] | undefined {
  if (!isPlainObject(value)) return undefined;
  const rawModels = value['models'];
  const rawData = value['data'];
  if (rawModels !== undefined && rawModels !== null && !Array.isArray(rawModels)) return undefined;
  if (rawData !== undefined && rawData !== null && !Array.isArray(rawData)) return undefined;
  const raw = rawModels ?? rawData ?? [];
  const models: XaiModel[] = [];
  for (const entry of raw) {
    const parsed = parseXaiModel(entry);
    if (parsed !== undefined) models.push(parsed);
  }
  return models;
}

async function listXaiModels(fetch: FetchFunction, url: string): Promise<SubscriptionModel[]> {
  const response = await fetch(url);
  if (!response.ok) throw new OAuthError('FLOW_FAILED', `SpaceXSI did not list its models: ${await describeResponse(response)}`);
  const models = await readJsonBody(response, parseXaiModelList, 'the SpaceXSI model list');
  return models.map((model) => {
    const aliases = (model.aliases ?? []).filter((alias) => typeof alias === 'string');
    const detail = [
      model.input_modalities?.includes('image') === true ? 'vision' : undefined,
      aliases.length === 0 ? undefined : `also ${aliases.join(', ')}`,
    ].filter((part) => part !== undefined);
    return { id: model.id, ...(detail.length === 0 ? {} : { detail: detail.join('; ') }) };
  });
}

function toCredentials(tokens: TokenResponse, previousRefresh: string): OAuthCredentials {
  const exp = decodeJwtPayload(tokens.access_token)?.['exp'];
  const expires = typeof exp === 'number' && exp > 0 ? exp * 1000 : expiryFrom(tokens.expires_in);
  return { access: tokens.access_token, refresh: tokens.refresh_token ?? previousRefresh, expires };
}
