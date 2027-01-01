import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { SemanticAgentObservation } from '@e2e-dev/core/lib/agent/observation';
import { isRelocatableDescriptor, relocateDescriptor } from '@e2e-dev/core/lib/cache/relocate';
import { appNavigation } from '@e2e-dev/core/lib/cache/route';
import { MAX_TRACE_INPUT_CHARS, type TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import { readDescriptor } from '@e2e-dev/core/lib/cache/trace-read';
import { ConfigurationError, errorMessage } from '@e2e-dev/core/lib/internal/errors';
import type { FuzzAction, FuzzCandidate, FuzzFailure } from './types.ts';
import type { FuzzSource } from './source.ts';

const target = z.custom<TraceTargetDescriptor>((raw) => {
  const descriptor = readDescriptor(raw);
  return descriptor !== undefined && isRelocatableDescriptor(descriptor) && isDeepStrictEqual(descriptor, raw);
});

const actionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('tap'), target }),
  z.strictObject({ kind: z.enum(['fill', 'select']), target, value: z.string().max(MAX_TRACE_INPUT_CHARS) }),
  z.strictObject({ kind: z.literal('back') }),
  z.strictObject({ kind: z.literal('scroll'), direction: z.enum(['up', 'down']) }),
  z.strictObject({ kind: z.literal('navigate'), url: z.string().min(1) }),
]);

const replaySchema = z.strictObject({
  version: z.literal(1),
  title: z.string().min(1),
  target: z.string().min(1),
  seed: z.string(),
  url: z.string().min(1),
  source: z.strictObject({ file: z.string().min(1), testId: z.string().min(1) }).optional(),
  stopped: z.string().optional(),
  avoid: z.array(z.string().min(1)).optional(),
  expected: z.strictObject({
    kind: z.enum(['noCrash', 'noConsoleErrors', 'noStuckLoading', 'backGoesBack', 'custom']),
    signature: z.string().min(1),
  }).optional(),
  actions: z.array(actionSchema).max(10_000),
});

export interface FuzzReplay {
  readonly version: 1;
  readonly title: string;
  readonly target: string;
  readonly seed: string;
  readonly url: string;
  readonly source?: FuzzSource | undefined;
  readonly stopped?: string | undefined;
  readonly avoid?: readonly string[] | undefined;
  readonly expected?: Pick<FuzzFailure, 'kind' | 'signature'> | undefined;
  readonly actions: readonly FuzzAction[];
}

export async function readReplay(file: string): Promise<FuzzReplay> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (cause) {
    throw new ConfigurationError('INVALID_CONFIG', `Cannot read fuzz replay ${file}: ${errorMessage(cause)}`);
  }
  const result = replaySchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new ConfigurationError('INVALID_CONFIG', `Invalid fuzz replay ${file} at ${issue.path.join('.')}: ${issue.message}`);
  }
  return result.data;
}

export function replayCandidate(
  recorded: FuzzAction,
  observation: SemanticAgentObservation,
  candidates: readonly FuzzCandidate[],
  appOrigin: string | undefined,
): FuzzCandidate | undefined {
  if ('target' in recorded) {
    const match = relocateDescriptor(recorded.target, observation.nodes);
    if (match.kind !== 'found') return undefined;
    const candidate = candidates.find(({ id, action }) =>
      id === match.id && action.kind === recorded.kind && (action.kind !== 'select' || (recorded.kind === 'select' && action.value === recorded.value)),
    );
    return candidate === undefined ? undefined : { ...candidate, action: recorded };
  }
  return candidates.find(({ action }) => {
    switch (recorded.kind) {
      case 'navigate': return action.kind === 'navigate' && appNavigation(action.url, appOrigin) === recorded.url;
      case 'scroll': return action.kind === 'scroll' && action.direction === recorded.direction;
      case 'back': return action.kind === 'back';
    }
  });
}
