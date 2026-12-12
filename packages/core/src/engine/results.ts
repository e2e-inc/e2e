/**
 * What an engine returns, held to the contract at the seam: a wrong shape
 * fails where the engine produced it, not as a missing member later.
 */

import { EngineError } from './contract.ts';
import type { EngineExtension, EngineSessionHandle, EngineStorageData } from './index.ts';
import type { ViewportIntersection } from './surface.ts';

/**
 * What `storage.get` returned, held to `EngineStorageData` at the seam: bytes,
 * and an ISO-8601 `expiresAt` when there is one. The message never quotes
 * the value, which is a credential.
 */
export function checkStorage(value: EngineStorageData, engineName: string): EngineStorageData {
  const invalid = (what: string): never => {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName}: storage.get() ${what}`, { retryable: false });
  };
  if (typeof value !== 'object' || value === null) return invalid('must return { data, expiresAt? }');
  const { data, expiresAt } = value as Partial<Record<keyof EngineStorageData, unknown>>;
  if (!(data instanceof Blob)) invalid(`returned data of type ${typeof data}, not a Blob`);
  if (expiresAt !== undefined && (typeof expiresAt !== 'string' || !ISO_TIME.test(expiresAt) || Number.isNaN(Date.parse(expiresAt)))) {
    invalid('returned an expiresAt that is not an ISO-8601 time');
  }
  return value;
}

/** An ISO-8601 date and time with a zone, as `Date.prototype.toISOString` and most engines write it. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** What `extend` may return. */
const EXTENSION_KEYS = ['context', 'metadata', 'screen', 'agentTools'] as const satisfies readonly (keyof EngineExtension)[];

/** An `extend` result held to its shape, so a wrong one fails where the engine built it, not as a missing member later. */
export function checkExtension(value: unknown, engineName: string): EngineExtension {
  const invalid = (what: string): never => {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName}: extend() ${what}`, { retryable: false });
  };
  if (!isPlainObject(value)) return invalid('must return a plain object of { context, metadata, screen, agentTools }');
  const { context, metadata, screen, agentTools } = value as Partial<Record<keyof EngineExtension, unknown>>;
  // An engine built for an older contract fails here instead of losing what core no longer reads, a hidden or symbol key included.
  const unknown = Reflect.ownKeys(value).find((key) => typeof key !== 'string' || !(EXTENSION_KEYS as readonly string[]).includes(key));
  if (unknown !== undefined) invalid(`returned ${String(unknown)}, which is not one of ${EXTENSION_KEYS.join(', ')}`);
  if (context !== undefined && !isPlainObject(context)) invalid('context must be a plain object of members');
  if (metadata !== undefined && !isPlainObject(metadata)) invalid('metadata must be a plain object of facts');
  if (screen !== undefined && typeof screen !== 'function') invalid('screen must be a function that returns the members of one screen');
  if (agentTools !== undefined && !isPlainObject(agentTools)) invalid('agentTools must be an object of defineTool values by name');
  return value as EngineExtension;
}

/**
 * What `extend().screen` returned for one screen, held to a plain object:
 * core copies its own properties onto the screen, so a class instance would
 * lose its prototype's methods there.
 */
export function checkScreenMembers(value: unknown, engineName: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName}: extend().screen must return a plain object of members`, { retryable: false });
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * An engine's `measureViewportIntersection` answer, held to the contract: a
 * matcher must never pass on a ratio outside 0 to 1, a missing verdict, or a
 * ratio that contradicts the verdict (`{ intersects: false, ratio: 1 }`).
 */
export function checkIntersection(value: ViewportIntersection, engineName: string): ViewportIntersection {
  const { intersects, ratio } = (value ?? {}) as Partial<Record<keyof ViewportIntersection, unknown>>;
  const validRatio =
    ratio === undefined || (typeof ratio === 'number' && ratio >= 0 && ratio <= 1 && ratio > 0 === intersects);
  if (typeof intersects !== 'boolean' || !validRatio) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `engine ${engineName} returned an invalid viewport intersection: intersects must be a boolean, and ratio a number from 0 to 1 that is above 0 exactly when intersects is true`,
      { retryable: false },
    );
  }
  return ratio === undefined ? { intersects } : { intersects, ratio };
}

/** The members of a handle that group a capability's methods or kinds: each an object when declared. */
const CAPABILITY_GROUPS = ['actions', 'pointerActions', 'keyboard', 'screens', 'storage', 'artifacts'] as const satisfies readonly (keyof EngineSessionHandle)[];

/**
 * What is wrong with the members an opened handle declares, or undefined:
 * a member that comes with another (`perform` with `actions`, `performAt`
 * with `pointerActions`, video's start with its stop) and a group missing a
 * required method. Read once at open, so a half-declared capability fails
 * there and not at its first use.
 */
export function handleShapeProblem(handle: EngineSessionHandle): string | undefined {
  const fn = (value: unknown): boolean => typeof value === 'function';
  for (const name of CAPABILITY_GROUPS) {
    const group: unknown = handle[name];
    if (group !== undefined && (typeof group !== 'object' || group === null)) return `declares ${name} as ${group === null ? 'null' : typeof group}, not an object`;
  }
  const kinds = (declared: { readonly kinds?: unknown } | undefined): boolean => Array.isArray(declared?.kinds) && declared.kinds.length > 0;
  const pairs: readonly (readonly [boolean, boolean, string])[] = [
    [handle.perform !== undefined, handle.actions !== undefined, 'declare perform and actions together'],
    [handle.performAt !== undefined, handle.pointerActions !== undefined, 'declare performAt and pointerActions together'],
    [handle.artifacts?.startVideo !== undefined, handle.artifacts?.stopVideo !== undefined, 'declare artifacts.startVideo and stopVideo together'],
  ];
  for (const [one, other, rule] of pairs) if (one !== other) return `must ${rule}`;
  if (handle.perform !== undefined && (!fn(handle.perform) || !kinds(handle.actions))) return 'must give perform with a non-empty actions.kinds';
  if (handle.performAt !== undefined && (!fn(handle.performAt) || !kinds(handle.pointerActions))) return 'must give performAt with a non-empty pointerActions.kinds';
  const groups: readonly (readonly [string, object | undefined, readonly string[]])[] = [
    ['keyboard', handle.keyboard, ['type', 'press']],
    ['screens', handle.screens, ['list', 'focus', 'close']],
    ['storage', handle.storage, ['get', 'set']],
    ['artifacts', handle.artifacts, ['screenshot']],
  ];
  for (const [name, group, required] of groups) {
    const missing = group === undefined ? undefined : required.find((method) => !fn((group as Record<string, unknown>)[method]));
    if (missing !== undefined) return `declares ${name} without ${name}.${missing}()`;
  }
  if (handle.screens !== undefined && !fn(handle.observe)) return 'declares screens without observe';
  return undefined;
}
