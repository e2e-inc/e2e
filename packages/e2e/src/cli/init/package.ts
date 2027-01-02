import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';

export interface PackageManifest {
  dependencies?: Record<string, string> | undefined;
  devDependencies?: Record<string, string> | undefined;
  peerDependencies?: Record<string, string> | undefined;
  optionalDependencies?: Record<string, string> | undefined;
  packageManager?: string | undefined;
  scripts?: Record<string, string> | undefined;
  [key: string]: unknown;
}

class ManifestError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(issues.join('; '));
  }
}

const STRING_MAP_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'scripts',
] as const;

function parseStringRecord(value: unknown, field: string, issues: string[]): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    issues.push(`${field}: expected an object`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__') continue;
    if (typeof entry !== 'string') issues.push(`${field}.${key}: expected a string`);
    else out[key] = entry;
  }
  return out;
}

function parsePackageManifest(raw: unknown): PackageManifest {
  if (!isPlainObject(raw)) throw new ManifestError(['package.json: expected an object']);
  const issues: string[] = [];
  const manifest: PackageManifest = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== '__proto__'));
  for (const field of STRING_MAP_FIELDS) {
    const parsed = parseStringRecord(raw[field], field, issues);
    if (parsed !== undefined) manifest[field] = parsed;
  }
  const pm = raw['packageManager'];
  if (pm !== undefined && typeof pm !== 'string') issues.push('packageManager: expected a string');
  if (issues.length > 0) throw new ManifestError(issues);
  return manifest;
}

export function readPackage(cwd: string) {
  const manifestPath = path.join(cwd, 'package.json');
  const original = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : undefined;
  const raw: unknown = original === undefined ? { private: true, type: 'module' } : JSON.parse(original);
  const manifest = parsePackageManifest(raw);
  return { original, manifest };
}

export function describeManifestError(cause: unknown): string {
  if (cause instanceof ManifestError) return cause.issues.join('; ');
  return cause instanceof Error ? cause.message : String(cause);
}

export function declaredSpec(manifest: PackageManifest, name: string): string | undefined {
  return [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies]
    .map((block) => block?.[name])
    .find((spec) => spec !== undefined);
}

export function declaresDependency(manifest: PackageManifest, name: string): boolean {
  return declaredSpec(manifest, name) !== undefined;
}

export function addDependencies(manifest: PackageManifest, dependencies: Readonly<Record<string, string>>) {
  const additions = Object.entries(dependencies).filter(([name]) => !declaresDependency(manifest, name));
  if (additions.length === 0) return { manifest, additions };
  return {
    manifest: { ...manifest, devDependencies: { ...manifest.devDependencies, ...Object.fromEntries(additions) } },
    additions,
  };
}

export function addScripts(manifest: PackageManifest, scripts: Readonly<Record<string, string>>) {
  const additions = Object.entries(scripts).filter(([name]) => manifest.scripts?.[name] === undefined);
  if (additions.length === 0) return { manifest, additions };
  return {
    manifest: { ...manifest, scripts: { ...manifest.scripts, ...Object.fromEntries(additions) } },
    additions,
  };
}

export function serializePackage(manifest: PackageManifest, original: string | undefined): string {
  const indent = original?.match(/\n([\t ]+)"/)?.[1] ?? '  ';
  const newline = original?.includes('\r\n') ? '\r\n' : '\n';
  const parsed: unknown = original === undefined ? undefined : JSON.parse(original);
  const written = isPlainObject(parsed) ? inOriginalOrder(manifest, parsed) : manifest;
  return `${JSON.stringify(written, null, indent).replaceAll('\n', newline)}${newline}`;
}

function inOriginalOrder(manifest: PackageManifest, original: Record<string, unknown>): Record<string, unknown> {
  const ordered = ordering(manifest, original);
  for (const section of ['devDependencies', 'scripts'] as const) {
    const block = manifest[section];
    const before = original[section];
    if (block === undefined || !isPlainObject(before)) continue;
    const entries = Object.entries(ordering(block, before));
    const keys = Object.keys(before);
    const sorted = section === 'devDependencies' && keys.every((key, index) => index === 0 || compareCodePoints(keys[index - 1]!, key) <= 0);
    ordered[section] = Object.fromEntries(sorted ? entries.toSorted(([a], [b]) => compareCodePoints(a, b)) : entries);
  }
  return ordered;
}

function ordering(value: Record<string, unknown>, reference: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(reference)) if (key in value) out[key] = value[key];
  for (const [key, entry] of Object.entries(value)) if (!(key in out)) out[key] = entry;
  return out;
}
