import path from 'node:path';
import { lockAddress, type LockAddress } from '../internal/local-socket.ts';

export { parseLine, readSocketLines } from '../internal/local-socket.ts';

export const STEP_ACTIONS = ['next', 'rest', 'stop'] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

export function isStepAction(value: string | undefined): value is StepAction {
  return (STEP_ACTIONS as readonly (string | undefined)[]).includes(value);
}

export interface StepAddress extends LockAddress {
  readonly log: string;
}

export function stepAddress(cwd: string): StepAddress {
  const { socket, lock, dir, id } = lockAddress('e2e-step', path.resolve(cwd));
  return { socket, lock, log: path.join(dir, `${id}-${process.pid}.log`) };
}
