import { builtin } from './builtin-id.ts';
import { prettyJsonChunks } from './write.ts';
import type { FinishedRun, Reporter } from '../run-types.ts';

/**
 * Prints the run's report-1 document to stdout once the report is written,
 * without waiting for another reporter's `onRunFinished`, and from
 * `onSummary` when `onRunFinished` never ran. It is not interactive, so
 * beside it alone the runner prints on stderr.
 */
export function json(): Reporter {
  const printed = new WeakSet<FinishedRun>();
  const print = (run: FinishedRun): void => {
    if (printed.has(run)) return;
    printed.add(run);
    for (const chunk of prettyJsonChunks(run.report)) {
      process.stdout.write(chunk);
    }
  };
  return builtin('json', {
    name: 'json',
    onRunFinished(run) {
      print(run);
      return Promise.resolve();
    },
    onSummary(_rows, run) {
      print(run);
    },
  }, true);
}
