import { classifyError } from '@e2e-dev/core/lib/internal/errors';

interface LiveStandaloneRun {
  readonly late: (cause: unknown) => void;
}

let strayInTurn: ((cause: unknown) => void) | undefined;
const liveRuns: LiveStandaloneRun[] = [];
let lastTest: string | undefined;

export function setStandaloneStrayInTurn(handler: ((cause: unknown) => void) | undefined): void {
  strayInTurn = handler;
}

export function setLastStandaloneTest(name: string): void {
  lastTest = name;
}

export function addLiveStandaloneRun(run: LiveStandaloneRun): void {
  liveRuns.push(run);
}

export function removeLiveStandaloneRun(run: LiveStandaloneRun): void {
  const index = liveRuns.indexOf(run);
  if (index !== -1) liveRuns.splice(index, 1);
}

export function claimStrayRejection(cause: unknown, warn: (message: string) => void): boolean {
  if (strayInTurn !== undefined) {
    strayInTurn(cause);
    return true;
  }
  const newest = liveRuns.at(-1);
  if (newest !== undefined) {
    newest.late(cause);
    return true;
  }
  if (lastTest === undefined) return false;
  warn(`a promise rejected after its session closed, most likely left by test "${lastTest}": ${classifyError(cause).message}`);
  return true;
}
