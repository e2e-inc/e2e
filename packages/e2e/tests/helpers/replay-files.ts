import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseReplay, serializeReplay, type ReplayRecording } from '@e2e-dev/core/lib/cache/replay-file';
import type { FixtureProject } from './run-project.ts';

export interface ReplayFile {
  readonly file: string;
  readonly source: string;
  readonly header: Readonly<Record<string, unknown>>;
}

export function replayFiles(project: FixtureProject): ReplayFile[] {
  const directory = path.join(project.dir, '.e2e', 'cache');
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith('.replay.md')).toSorted().map((name) => {
    const file = path.join(directory, name);
    const source = readFileSync(file, 'utf8');
    const read = parseReplay(source);
    return { file, source, header: read.status === 'hit' ? { ...read.recording } : {} };
  });
}

export function onlyReplay(project: FixtureProject): ReplayFile {
  const files = replayFiles(project);
  if (files.length !== 1) throw new Error(`expected one recording, found ${String(files.length)}`);
  return files[0]!;
}

export function editReplay(project: FixtureProject, from: string, to: string): void {
  const { file, source } = onlyReplay(project);
  if (!source.includes(from)) throw new Error(`the recording does not hold ${JSON.stringify(from)}:\n${source}`);
  writeFileSync(file, source.replace(from, to));
}

export function rewriteReplay(project: FixtureProject, change: (recording: ReplayRecording) => ReplayRecording): void {
  const { file, source } = onlyReplay(project);
  const read = parseReplay(source);
  if (read.status !== 'hit') throw new Error(`cannot read ${file}: ${JSON.stringify(read)}`);
  writeFileSync(file, serializeReplay(change(read.recording)));
}

const DIGEST = '0'.repeat(8);

export function replaySource(recording: Partial<ReplayRecording> = {}): string {
  return serializeReplay({
    key: 'a'.repeat(64),
    kind: 'act',
    summary: 'upgraded the plan',
    actions: 1,
    test: 'tests/billing.e2e.ts::upgrades the plan',
    target: 'web',
    call: 'c'.repeat(64),
    keyedBy: { cacheSchema: DIGEST, policyVersion: DIGEST, project: DIGEST, platform: DIGEST, engineName: DIGEST, appIdentity: DIGEST, agentContextDigest: DIGEST },
    body: `await screen.getByRole('button', 'Upgrade').tap();
await expect(screen.getByRole('heading', 'Pro')).toBeVisible();`,
    ...recording,
  });
}
