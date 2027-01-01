import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import type { SessionHints } from '../session-tools/surface.ts';

export interface FactoryRefValue {
  readonly package: string;
  readonly export?: string | undefined;
  readonly options?: Record<string, unknown> | undefined;
}

export interface OpenSessionOptions {
  readonly attach?: string | undefined;
  readonly target?: string | undefined;
  readonly config?: string | undefined;
  readonly headed?: boolean | undefined;
  readonly path?: string | undefined;
  readonly test?: string | undefined;
  readonly engine?: string | FactoryRefValue | undefined;
  readonly cwd?: string | undefined;
}

const FACTORY_REF_KEYS = new Set(['package', 'export', 'options']);
const OPEN_SESSION_KEYS = new Set(['attach', 'target', 'config', 'headed', 'path', 'test', 'engine', 'cwd']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeRecord(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__') continue;
    out[key] = entry;
  }
  return out;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validateFactoryRef(value: unknown, issues: string[], prefix = 'engine'): FactoryRefValue | undefined {
  const field = (name: string): string => (prefix === '' ? name : `${prefix}.${name}`);
  if (!isRecord(value)) {
    issues.push(prefix === '' ? 'expected an object' : `${prefix}: expected a non-empty string or object`);
    return undefined;
  }
  const unknownKeys = Object.keys(value).filter((key) => !FACTORY_REF_KEYS.has(key));
  if (unknownKeys.length > 0) {
    issues.push(`${prefix === '' ? '' : `${prefix}: `}unrecognized key(s): ${unknownKeys.join(', ')}`);
    return undefined;
  }
  const pkg = value['package'];
  if (!isNonEmptyString(pkg)) {
    issues.push(`${field('package')}: expected a non-empty string`);
    return undefined;
  }
  const exp = value['export'];
  if (exp !== undefined && !isNonEmptyString(exp)) {
    issues.push(`${field('export')}: expected a non-empty string`);
    return undefined;
  }
  const opts = value['options'];
  if (opts !== undefined && !isRecord(opts)) {
    issues.push(`${field('options')}: expected an object`);
    return undefined;
  }
  return {
    package: pkg,
    ...(exp === undefined ? {} : { export: exp }),
    ...(opts === undefined ? {} : { options: sanitizeRecord(opts) }),
  };
}

export function parseFactoryRef(
  value: unknown,
): { readonly success: true; readonly data: FactoryRefValue } | { readonly success: false; readonly issues: readonly string[] } {
  const issues: string[] = [];
  const data = validateFactoryRef(value, issues, '');
  return data !== undefined && issues.length === 0 ? { success: true, data } : { success: false, issues };
}

export function parseOpenSessionOptions(
  value: unknown,
): { readonly success: true; readonly data: OpenSessionOptions } | { readonly success: false; readonly issues: readonly string[] } {
  if (!isRecord(value)) return { success: false, issues: ['expected an object'] };
  const issues: string[] = [];
  const unknownKeys = Object.keys(value).filter((key) => !OPEN_SESSION_KEYS.has(key));
  if (unknownKeys.length > 0) issues.push(`unrecognized key(s): ${unknownKeys.join(', ')}`);

  const out: {
    attach?: string;
    target?: string;
    config?: string;
    headed?: boolean;
    path?: string;
    test?: string;
    engine?: string | FactoryRefValue;
    cwd?: string;
  } = {};

  for (const field of ['attach', 'target', 'config', 'path', 'test', 'cwd'] as const) {
    const raw = value[field];
    if (raw === undefined) continue;
    if (!isNonEmptyString(raw)) issues.push(`${field}: expected a non-empty string`);
    else out[field] = raw;
  }

  const headed = value['headed'];
  if (headed !== undefined) {
    if (typeof headed !== 'boolean') issues.push('headed: expected a boolean');
    else out.headed = headed;
  }

  const engine = value['engine'];
  if (engine !== undefined) {
    if (typeof engine === 'string') {
      if (engine.length === 0) issues.push('engine: expected a non-empty string');
      else out.engine = engine;
    } else {
      const ref = validateFactoryRef(engine, issues);
      if (ref !== undefined) out.engine = ref;
    }
  }

  return issues.length === 0 ? { success: true, data: out } : { success: false, issues };
}

function firstSet(options: OpenSessionOptions, names: readonly (keyof OpenSessionOptions)[]): keyof OpenSessionOptions | undefined {
  return names.find((name) => options[name] !== undefined);
}

export function validateOpenSessionOptions(options: OpenSessionOptions, hints: SessionHints): void {
  const refuse = (message: string): never => {
    throw new ConfigurationError('INVALID_ARGUMENT', `${hints.openName}: ${message}`);
  };
  const name = hints.argName;
  if (options.attach !== undefined) {
    const clash = firstSet(options, ['target', 'config', 'test', 'engine', 'path', 'headed']);
    if (clash !== undefined) refuse(`${name('attach')} cannot be combined with ${name(clash)}`);
    return;
  }
  if (options.engine !== undefined) {
    const needsConfig = firstSet(options, ['config', 'target', 'test']);
    if (needsConfig !== undefined) {
      refuse(`${name(needsConfig)} names part of a config file, and ${name('engine')} opens a session without one; pass one or the other`);
    }
  }
  if (options.path !== undefined && options.test !== undefined) {
    refuse(`${name('test')} leaves the session on the screen where the test stopped, so ${name('path')} has nothing to open; pass one or the other`);
  }
}
