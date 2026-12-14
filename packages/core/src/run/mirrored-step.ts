import type { StepProgressFact, StepRecord } from './steps.ts';

/**
 * What becomes of each field of a session's step record in the test's record
 * of the step. Exhaustive, so a field added to `StepRecord` is decided here.
 * - `own`: the test's: its place in the test's record, and when it started.
 * - `start`: told when the step starts.
 * - `told`: gathered as the step runs.
 * - `taken`: copied when the step ends.
 * - `dropped`: counts in the session's own step indexes or artifact ids.
 */
const FIELDS = {
  id: 'own', index: 'own', actor: 'own', parent: 'own', startedAt: 'own', phase: 'own',
  kind: 'start', api: 'start', label: 'start', source: 'start',
  events: 'told',
  status: 'taken', durationMs: 'taken', observationRevision: 'taken', observationTruncated: 'taken', explanation: 'taken',
  visionInput: 'taken', visionDegraded: 'taken', visionOnly: 'taken', viewport: 'taken', metrics: 'taken', cache: 'taken',
  turns: 'taken', model: 'taken', agent: 'taken', error: 'taken',
  screen: 'dropped', artifacts: 'dropped',
} as const satisfies Record<keyof StepRecord, 'own' | 'start' | 'told' | 'taken' | 'dropped'>;

type TakenField = { [Key in keyof typeof FIELDS]: (typeof FIELDS)[Key] extends 'taken' ? Key : never }[keyof typeof FIELDS];

const TAKEN = (Object.keys(FIELDS) as (keyof typeof FIELDS)[]).filter((key): key is TakenField => FIELDS[key] === 'taken');

/** How a session's step went, as the test's record of it takes it. */
export type GuestResult = Pick<StepRecord, TakenField>;

/** A step of the session as the test's recorder lets it be told, once filed there (`StepRecorder.guest`). */
export interface GuestRecord {
  /** The id the test's recorder gave this mirrored step. */
  readonly id: string;
  /** The step's index in the test's record. */
  readonly index: number;
  /** Counts the step as a check that passed: it confirms the steps that began before it, of every session of the test. */
  verified(): void;
  /** Attaches an artifact id from the test's artifact sink to this mirrored step. */
  attachArtifact(artifactId: string): void;
  /** Tells of the step's progress; an event is kept on the step's record. */
  tell(progress: Exclude<StepProgressFact, { readonly phase: 'start' | 'end' }>): void;
  /** Ends the step with how it went. */
  end(result: GuestResult): void;
}

/** Copy only the fields a second recorder carries over from the original step. */
export function mirroredResult(theirs: StepRecord): GuestResult {
  const result: GuestResult = { status: theirs.status, durationMs: theirs.durationMs };
  const take = <Key extends TakenField>(key: Key): void => {
    const value = theirs[key];
    if (value !== undefined) result[key] = structuredClone(value);
  };
  for (const key of TAKEN) take(key);
  return result;
}
