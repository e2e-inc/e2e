#!/usr/bin/env node
import { main } from './cli.ts';

const interrupted = new AbortController();
const stop = (): void => interrupted.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.exitCode = await main(process.argv.slice(2), undefined, interrupted.signal);
process.off('SIGINT', stop);
process.off('SIGTERM', stop);
