import type { TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import type { Locator } from '@e2e-dev/core/lib/types';
import type { TestFixtures } from '../types/fixtures.ts';

export type FuzzFixtures = Pick<TestFixtures, 'app' | 'screen'>;

export type WebScreen = FuzzFixtures['screen'] & {
  evaluate?(expression: string): Promise<unknown>;
  locator?(selector: string): Locator;
};

export interface FuzzInputs {
  emailAddress(): string;
  integer(range: { min: number; max: number }): number;
  constantFrom<T extends string | number>(first: T, ...rest: T[]): T;
}

export interface FuzzInvariants {
  readonly noCrash?: boolean;
  readonly noConsoleErrors?: boolean;
  readonly noStuckLoading?: string | false;
  readonly backGoesBack?: boolean;
  readonly custom?: (fixtures: FuzzFixtures) => void | Promise<void>;
}

export interface FuzzOptions {
  /** Open this URL or path when setup needs only navigation. */
  readonly url?: string;
  /** Recreate the same starting state before every run and shrink attempt. */
  readonly start?: (fixtures: FuzzFixtures) => void | Promise<void>;
  readonly steps?: number;
  readonly runs?: number;
  /** Stop exploring after this duration, for example '10m'. */
  readonly budget?: string;
  readonly seed?: number | string | undefined;
  readonly allow?: readonly { readonly url: string | RegExp }[];
  readonly avoid?: readonly { readonly role?: string; readonly name?: string | RegExp; readonly testId?: string }[];
  readonly inputs?: Readonly<Record<string, (fc: FuzzInputs) => string | number>>;
  readonly invariants?: FuzzInvariants;
  /** Ask the configured agent to choose among allowed actions while exploring. */
  readonly guide?: string;
  readonly maxGuideCalls?: number;
}

export type FuzzAction =
  | { readonly kind: 'tap'; readonly target: TraceTargetDescriptor }
  | { readonly kind: 'fill' | 'select'; readonly target: TraceTargetDescriptor; readonly value: string }
  | { readonly kind: 'scroll'; readonly direction: 'up' | 'down' }
  | { readonly kind: 'back' }
  | { readonly kind: 'navigate'; readonly url: string };

export interface FuzzCandidate {
  readonly action: FuzzAction;
  readonly id?: string;
  readonly label: string;
}

export interface FuzzFailure {
  readonly kind: keyof FuzzInvariants;
  readonly message: string;
  readonly signature: string;
  readonly observedAfterMs?: number;
  readonly expectedUrl?: string;
  readonly timeoutMs?: number;
  readonly busyAttribute?: boolean;
}
