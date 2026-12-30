import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

interface Transition {
  readonly machine: string;
  readonly event?: readonly [name: string, ...args: (string | boolean)[]];
  readonly state: Readonly<Record<string, string | number | boolean>>;
}

function actionName([name, ...args]: NonNullable<Transition['event']>): string {
  return args.length === 0 ? name : `${name}(${args.map((arg) => (typeof arg === 'boolean' ? String(arg).toUpperCase() : JSON.stringify(arg))).join(',')})`;
}

export class ReplayTraces {
  private readonly machines = new Map<string, Transition[]>();
  private readonly listen = (message: unknown): void => {
    const transition = message as Transition;
    this.machines.set(transition.machine, [...(this.machines.get(transition.machine) ?? []), transition]);
  };

  constructor() {
    subscribe('e2e:replay', this.listen);
  }

  get last(): { readonly events: readonly string[]; readonly state: Transition['state'] } {
    const transitions = [...this.machines.values()].at(-1) ?? [];
    return { events: transitions.flatMap(({ event }) => (event === undefined ? [] : [actionName(event)])), state: transitions.at(-1)?.state ?? {} };
  }

  close(label: string): void {
    unsubscribe('e2e:replay', this.listen);
    const directory = process.env['E2E_REPLAY_TRACE_DIR'];
    if (directory === undefined) return;
    mkdirSync(directory, { recursive: true });
    for (const [index, transitions] of [...this.machines.values()].entries()) {
      const lines = transitions.map(({ event, state }) => JSON.stringify(event === undefined ? state : { action: actionName(event), state }));
      writeFileSync(path.join(directory, `${label.replace(/[^a-z0-9]+/giu, '-')}-${String(index + 1)}.ndjson`), `${lines.join('\n')}\n`);
    }
  }
}
