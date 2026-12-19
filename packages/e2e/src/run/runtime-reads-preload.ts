/**
 * Preloaded through `NODE_OPTIONS` into an app command a run with the
 * result cache starts, and every Node process it starts: appends each local
 * request and listening port `observeReads` notes to
 * `<dir>/<pid>-<thread>.jsonl`, one `[time, kind, value]` per line, with
 * the process's `NODE_ENV` and arguments after a port, which tell a
 * production server apart, for the runner to read once the run ends. The runner makes the directory,
 * private and outside the project, with `RUNTIME_READS_SENTINEL` in it,
 * which the first failure to note a use removes, so the runner keeps no
 * pass the logs may not account for. The sentinel holds the origins of
 * the run's apps, as a JSON list, whose requests are noted whatever their
 * host.
 */

import fs from 'node:fs';
import path from 'node:path';
import { threadId } from 'node:worker_threads';
import { observeReads, RUNTIME_READS_DIR_ENV, RUNTIME_READS_SENTINEL } from './runtime-reads.ts';

const directory = process.env[RUNTIME_READS_DIR_ENV];

if (directory !== undefined) {
  const log = path.join(directory, `${process.pid}-${threadId}.jsonl`);
  const sentinel = path.join(directory, RUNTIME_READS_SENTINEL);
  let origins: unknown;

  // A sentinel the runner did not write, or one a failure removed, gives no origins, which fails.
  try {
    origins = JSON.parse(fs.readFileSync(sentinel, 'utf8'));
  } catch {
    origins = undefined;
  }

  observeReads({
    sink: (kind, value, at) => fs.appendFileSync(log, `${JSON.stringify(kind === 'listen' ? [at, kind, value, process.env['NODE_ENV'] ?? '', process.argv.slice(1)] : [at, kind, value])}\n`),
    onFailure: () => fs.unlinkSync(sentinel),
    origins: Array.isArray(origins) && origins.every((origin) => typeof origin === 'string') ? origins : undefined,
  });
}
