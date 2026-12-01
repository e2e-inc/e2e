import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { engineImportProblems, fixtureExportsAt, resolveEntryExports, type EngineImportCheck, type EngineImportMap, type ImportKind } from './engine-exports.ts';

describe('floor export checks with in-memory fixtures', () => {
  const exported = (values: readonly string[], types: readonly string[] = [], unverifiable: readonly string[] = []) => ({
    values: new Set(values),
    types: new Set(types),
    unverifiable: new Set(unverifiable),
  });

  it('verifies every import against fixture export sets for two floors', () => {
    const checks: EngineImportCheck[] = [
      {
        packageName: '@e2e-dev/web',
        packagePath: 'packages/web/package.json',
        sibling: 'e2e',
        floor: '0.23.0',
        imports: new Map([['engine', new Map<string, ImportKind>([['stepTimeout', 'value'], ['EngineDoctorCheck', 'type']])]]),
      },
      {
        packageName: '@e2e-dev/acp',
        packagePath: 'packages/acp/package.json',
        sibling: 'e2e',
        floor: '0.22.0',
        imports: new Map([['agent', new Map<string, ImportKind>([['acp', 'value']])]]),
      },
    ];
    const { problems, unverifiable, verified } = engineImportProblems(checks, (_sibling, subpath, version) =>
      subpath === 'engine' && version === '0.23.0' ? exported(['stepTimeout'], ['EngineDoctorCheck']) : exported(['acp']),
    );
    assert.deepEqual(problems, []);
    assert.deepEqual(unverifiable, []);
    assert.equal(verified, 2);
  });

  it('catches the original bug: web imports stepTimeout, which the earlier fixture entry does not export', () => {
    const earlier = new Map([
      ['src/engine/index.ts', `export { EngineError } from './errors.ts';\nexport type { NodeRef } from './contract.ts';\n`],
      ['src/engine/errors.ts', `export class EngineError extends Error {}\n`],
      ['src/engine/contract.ts', `export type NodeRef = string;\n`],
    ]);
    const later = new Map([
      [
        'src/engine/index.ts',
        `export { EngineError } from './errors.ts';\nexport { stepTimeout } from './timing.ts';\nexport type { NodeRef, EngineDoctorCheck } from './contract.ts';\n`,
      ],
      ['src/engine/errors.ts', `export class EngineError extends Error {}\n`],
      ['src/engine/timing.ts', `export function stepTimeout(): void {}\n`],
      ['src/engine/contract.ts', `export type NodeRef = string;\nexport type EngineDoctorCheck = { ok: boolean };\n`],
    ]);
    const atEarlier = resolveEntryExports((path) => earlier.get(path), 'src/engine/index.ts');
    const atLater = resolveEntryExports((path) => later.get(path), 'src/engine/index.ts');
    assert.equal(atEarlier?.values.has('stepTimeout'), false);
    assert.equal(atEarlier?.types.has('EngineDoctorCheck'), false);
    assert.equal(atLater?.values.has('stepTimeout'), true);
    assert.equal(atLater?.types.has('EngineDoctorCheck'), true);
    const imports: EngineImportMap = new Map([['engine', new Map<string, ImportKind>([['stepTimeout', 'value']])]]);
    const check = (floor: string): EngineImportCheck => ({ packageName: '@e2e-dev/web', packagePath: 'packages/web/package.json', sibling: 'e2e', floor, imports });
    const { problems: earlierProblems } = engineImportProblems([check('0.22.0')], () => atEarlier);
    assert.equal(earlierProblems.length, 1);
    assert.match(earlierProblems[0]!, /imports `stepTimeout` from e2e\/engine/);
    const { problems: laterProblems } = engineImportProblems([check('0.23.0')], () => atLater);
    assert.deepEqual(laterProblems, []);
  });

  it('fails a default import against an entry with no default export, and passes once one is added', () => {
    const withoutDefault = new Map([
      ['src/engine/index.ts', `export function stepTimeout(): void {}\n`],
    ]);
    const withDefault = new Map([
      ['src/engine/index.ts', `export default function makeEngine(): void {}\nexport function stepTimeout(): void {}\n`],
    ]);
    const atWithout = resolveEntryExports((path) => withoutDefault.get(path), 'src/engine/index.ts');
    const atWith = resolveEntryExports((path) => withDefault.get(path), 'src/engine/index.ts');
    assert.equal(atWithout?.values.has('default'), false);
    assert.equal(atWith?.values.has('default'), true);
    const imports: EngineImportMap = new Map([['engine', new Map<string, ImportKind>([['default', 'value']])]]);
    const check = (floor: string): EngineImportCheck => ({ packageName: '@e2e-dev/web', packagePath: 'packages/web/package.json', sibling: 'e2e', floor, imports });
    const { problems: withoutProblems } = engineImportProblems([check('0.22.0')], () => atWithout);
    assert.equal(withoutProblems.length, 1);
    assert.match(withoutProblems[0]!, /imports `default` from e2e\/engine/);
    const { problems: withProblems } = engineImportProblems([check('0.23.0')], () => atWith);
    assert.deepEqual(withProblems, []);
  });

  it('counts a type-star re-export as a type, not a value, in fixture entries', () => {
    const files = new Map([
      ['src/engine/index.ts', `export type * from './contract.ts';\nexport { parseKey } from './contract.ts';\n`],
      [
        'src/engine/contract.ts',
        `export function isKeyModifier(value: unknown): boolean { return false; }\nexport function parseKey(value: string): string { return value; }\nexport type KeyModifier = 'Shift';\n`,
      ],
    ]);
    const exportedAt = resolveEntryExports((path) => files.get(path), 'src/engine/index.ts');
    assert.equal(exportedAt?.values.has('isKeyModifier'), false);
    // A function reached through `export type *` has no value to
    // re-export, but its name is usable as a type through `typeof`, so a
    // type-only import of it is satisfied.
    assert.equal(exportedAt?.types.has('isKeyModifier'), true);
    assert.equal(exportedAt?.values.has('parseKey'), true);
    assert.equal(exportedAt?.types.has('KeyModifier'), true);
  });
});

describe('fixtureExportsAt', () => {
  const fixture = {
    package: 'e2e',
    version: '0.15.0',
    exports: {
      engine: { values: ['ConfigurationError', 'rejectUnknownKeys'], types: ['NodeRef'] },
    },
  };

  it('reads the export sets of a subpath the fixture lists', () => {
    const exported = fixtureExportsAt(fixture, 'e2e', '0.15.0', 'engine');
    assert.notEqual(exported, 'missing');
    assert.notEqual(exported, undefined);
    if (exported === undefined || exported === 'missing') return;
    assert.deepEqual([...exported.values].toSorted(), ['ConfigurationError', 'rejectUnknownKeys']);
    assert.deepEqual([...exported.types], ['NodeRef']);
  });

  it('answers missing for a subpath the fixture does not list', () => {
    assert.equal(fixtureExportsAt(fixture, 'e2e', '0.15.0', 'agent'), 'missing');
  });

  it('answers undefined for a fixture of another version or package', () => {
    assert.equal(fixtureExportsAt(fixture, 'e2e', '0.15.1', 'engine'), undefined);
    assert.equal(fixtureExportsAt(fixture, '@e2e-dev/core', '0.15.0', 'engine'), undefined);
  });

  it('answers undefined for a malformed fixture', () => {
    assert.equal(fixtureExportsAt({ package: 'e2e' }, 'e2e', '0.15.0', 'engine'), undefined);
    assert.equal(
      fixtureExportsAt({ package: 'e2e', version: '0.15.0', exports: { engine: { values: 'nope', types: [] } } }, 'e2e', '0.15.0', 'engine'),
      undefined,
    );
  });

  it('lists every subpath the published package exports', () => {
    const raw: unknown = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/e2e@0.15.0.json', import.meta.url)), 'utf8'));
    assert.ok(typeof raw === 'object' && raw !== null && 'exports' in raw && typeof raw.exports === 'object' && raw.exports !== null);
    assert.deepEqual(Object.keys(raw.exports as Record<string, unknown>).toSorted(), ['', 'agent', 'engine', 'oauth/chatgpt', 'oauth/copilot', 'oauth/grok']);
  });

  it('verifies the published e2e@0.15.0 floor: a known present export passes beside the missing one', () => {
    const raw: unknown = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/e2e@0.15.0.json', import.meta.url)), 'utf8'));
    const imports: EngineImportMap = new Map([
      ['engine', new Map<string, ImportKind>([['ConfigurationError', 'value'], ['stepTimeout', 'value']])],
    ]);
    const check: EngineImportCheck = {
      packageName: '@e2e-dev/limrun',
      packagePath: 'packages/limrun/package.json',
      sibling: 'e2e',
      floor: '0.15.0',
      imports,
    };
    const { problems, unverifiable } = engineImportProblems(
      [check],
      (sibling, subpath, version) => fixtureExportsAt(raw, sibling, version, subpath),
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /imports `stepTimeout` from e2e\/engine, but e2e@0\.15\.0 does not export it/);
    assert.deepEqual(unverifiable, []);
  });
});
