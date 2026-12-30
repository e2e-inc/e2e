import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import type { ReplayKind } from '../cache/identity.ts';

export type ReplayPort = 'screen' | 'tools';

export interface ReplayState {
  readonly stepKind: ReplayKind;
  readonly strict: boolean;
  readonly edited: boolean;
  readonly phase: 'lookup' | 'executing' | 'live' | 'verifyOnly' | 'passed' | 'failed';
  readonly effect: 'none' | 'inFlight' | 'confirmed' | 'unknown';
  readonly source: 'none' | 'replay' | 'live';
  readonly replayRan: boolean;
  readonly modelCalls: number;
  readonly mutatingDispatches: number;
  readonly unsentDispatches?: number;
  readonly statementDispatches: number;
  readonly doubleMutated: boolean;
  readonly pending: 'idle' | 'armed' | 'sent';
  readonly port: 'none' | ReplayPort;
  readonly completed: boolean;
  readonly verified: boolean;
  readonly replayHit: boolean;
  readonly adjudicated: boolean;
  readonly partial: boolean;
  readonly cancelled: boolean;
  readonly fenced: boolean;
  readonly staged: boolean;
  readonly storeOp: 'none' | 'write' | 'evict';
}

export type ReplayEvent =
  | readonly ['lookup', hit: boolean]
  | readonly ['runCode' | 'scriptError' | 'nextBlock' | 'nextStatement' | 'takeOver' | 'lock' | 'cancel' | 'deadline' | 'reject']
  | readonly ['arm' | 'dispatch', target: ReplayPort]
  | readonly ['result', confirmed: boolean]
  | readonly ['complete' | 'adjudicate', ok: boolean]
  | readonly ['settle', passingAttempt: boolean];

interface MachineState extends ReplayState {
  readonly settledEffect: 'none' | 'confirmed';
}

type Change = Partial<MachineState>;

function initialState(kind: ReplayState['stepKind'], strict: boolean): MachineState {
  return {
    stepKind: kind,
    strict,
    edited: false,
    phase: 'lookup',
    effect: 'none',
    source: 'none',
    replayRan: false,
    modelCalls: 0,
    mutatingDispatches: 0,
    statementDispatches: 0,
    doubleMutated: false,
    pending: 'idle',
    port: 'none',
    completed: false,
    verified: false,
    replayHit: false,
    adjudicated: false,
    partial: false,
    cancelled: false,
    fenced: false,
    staged: false,
    storeOp: 'none',
    settledEffect: 'none',
  };
}

function ended(state: ReplayState): boolean {
  return state.phase === 'passed' || state.phase === 'failed';
}

function miss(state: MachineState): Change {
  return { phase: state.strict ? 'failed' : 'live' };
}

function readOnly(state: MachineState): Change {
  return state.strict ? { phase: 'failed' } : { phase: 'verifyOnly', fenced: true, modelCalls: state.modelCalls + 1 };
}

function abort(state: MachineState): Change {
  return {
    phase: 'failed',
    pending: 'idle',
    port: 'none',
    ...(state.pending === 'sent' ? { effect: 'unknown', fenced: true, partial: true } : {}),
    ...(state.pending === 'armed' ? { effect: state.settledEffect } : {}),
  };
}

function locked(state: MachineState): Change {
  return { partial: true, ...readOnly(state) };
}

function handsOver({ source, strict, edited, effect, statementDispatches }: MachineState): boolean {
  return source === 'replay' && !strict && !edited && effect === 'confirmed' && statementDispatches === 0;
}

function scriptError(state: MachineState): Change {
  if (state.effect !== 'none') return locked(state);
  return state.source === 'live' ? { partial: true, phase: 'live' } : miss(state);
}

function completed(state: MachineState, ok: boolean): Change {
  if (ok) {
    const staged = state.source === 'live' && !state.strict && !state.edited && !state.partial;
    return { completed: true, verified: true, replayHit: state.source === 'replay', phase: 'passed', ...(staged ? { staged } : {}) };
  }
  if (state.stepKind === 'act') return { completed: true, ...readOnly(state) };
  return state.source === 'live' ? { phase: 'failed' } : miss(state);
}

function settled(state: MachineState, passingAttempt: boolean): Change | undefined {
  if (!ended(state) || state.strict || state.edited || state.storeOp !== 'none') return undefined;
  if (passingAttempt) return state.staged ? { storeOp: 'write' } : {};
  return state.replayRan && !state.cancelled ? { storeOp: 'evict' } : {};
}

function transition(state: MachineState, event: ReplayEvent): Change | undefined {
  const { phase, pending } = state;
  const running = phase === 'executing' && pending === 'idle';
  switch (event[0]) {
    case 'lookup':
      if (phase !== 'lookup') return undefined;
      return event[1] ? { source: 'replay', replayRan: true, phase: 'executing' } : miss(state);
    case 'runCode':
      return phase === 'live' ? { modelCalls: state.modelCalls + 1, source: 'live', phase: 'executing' } : undefined;
    case 'arm':
      if (!running || state.stepKind !== 'act' || state.effect === 'unknown') return undefined;
      return { port: event[1], settledEffect: state.effect === 'confirmed' ? 'confirmed' : 'none', effect: 'inFlight', pending: 'armed' };
    case 'dispatch':
      if (phase !== 'executing' || pending !== 'armed' || event[1] !== state.port) return undefined;
      return {
        doubleMutated: state.doubleMutated || state.fenced,
        mutatingDispatches: state.mutatingDispatches + 1,
        statementDispatches: state.statementDispatches + 1,
        pending: 'sent',
      };
    case 'reject':
      if (phase !== 'executing' || pending !== 'sent') return undefined;
      return {
        effect: state.settledEffect,
        pending: 'idle',
        port: 'none',
        unsentDispatches: (state.unsentDispatches ?? 0) + 1,
        statementDispatches: state.statementDispatches - 1,
      };
    case 'result':
      if (phase !== 'executing' || pending !== 'sent') return undefined;
      if (event[1]) return { effect: 'confirmed', pending: 'idle', port: 'none' };
      return { effect: 'unknown', pending: 'idle', port: 'none', partial: true, fenced: true, ...readOnly(state) };
    case 'scriptError':
      return running ? scriptError(state) : undefined;
    case 'nextBlock':
      return running && state.source === 'live' ? { phase: 'live' } : undefined;
    case 'nextStatement':
      return running && state.source === 'replay' ? { statementDispatches: 0 } : undefined;
    case 'takeOver':
      return running && handsOver(state) ? { phase: 'live' } : undefined;
    case 'lock':
      return running && state.stepKind === 'act' ? locked(state) : undefined;
    case 'complete':
      return running && (state.stepKind !== 'act' || state.effect === 'confirmed') ? completed(state, event[1]) : undefined;
    case 'adjudicate':
      if (phase !== 'verifyOnly') return undefined;
      return { adjudicated: event[1], phase: event[1] && state.completed && state.effect === 'confirmed' ? 'passed' : 'failed' };
    case 'cancel':
      return ended(state) ? undefined : { cancelled: true, ...abort(state) };
    case 'deadline':
      return ended(state) ? undefined : abort(state);
    case 'settle':
      return settled(state, event[1]);
  }
}

const observers = channel('e2e:replay');

export class ReplayMachine {
  private readonly id = randomUUID();
  private current: MachineState;

  constructor(kind: ReplayState['stepKind'], strict: boolean) {
    this.current = initialState(kind, strict);
  }

  get state(): ReplayState {
    return this.current;
  }

  get ended(): boolean {
    return ended(this.current);
  }

  found(edited: boolean): void {
    this.current = { ...this.current, edited };
    this.publish(undefined);
    this.send(['lookup', true]);
  }

  missed(edited: boolean): void {
    this.current = { ...this.current, edited };
    this.publish(undefined);
    this.send(['lookup', false]);
  }

  send(event: ReplayEvent): boolean {
    const change = transition(this.current, event);
    if (change === undefined) return false;
    this.current = { ...this.current, ...change };
    this.publish(event);
    return true;
  }

  complete(ok: boolean, moved: boolean): boolean {
    if (moved && this.current.effect === 'none' && this.send(['arm', 'screen'])) {
      this.send(['dispatch', 'screen']);
      this.send(['result', true]);
    }
    return this.send(['complete', ok]);
  }

  endUnproven(): void {
    this.send(['deadline']);
  }

  private publish(event: ReplayEvent | undefined): void {
    if (!observers.hasSubscribers) return;
    const { settledEffect: _settled, ...state } = this.current;
    observers.publish({ machine: this.id, ...(event === undefined ? {} : { event }), state });
  }
}
