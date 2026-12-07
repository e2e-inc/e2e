import { existsSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { type Command, InvalidArgumentError, Option } from 'commander';
import { detectPackageManager, execCommand, runScriptCommand } from '../internal/package-manager.ts';
import type { Shard, TagMode } from '../collect/select.ts';
import type { ListedPair, RunOptions } from '../run/runner.ts';
import { BUILTIN_REPORTERS, isBuiltinReporter } from '../report/builtin-id.ts';
import { bounded } from '../report/format.ts';
import type { RecordingMode } from '@e2e-dev/core/lib/types';
import type { BuiltinReporter } from '../run-types.ts';
import { isRecordingMode, legacyTraceSpelling, RECORDING_MODES } from '@e2e-dev/core/lib/internal/recording-modes';
import { isCiMode } from '@e2e-dev/core/lib/config/resolve';
import { helpSection, pc } from './help.ts';
import { EXIT_CODES } from './exit-codes.ts';
import { ERROR_CODE_LIMIT } from './feedback.ts';
import { parseList, parseNames } from './parse-names.ts';
import { compileTitlePattern } from './title-pattern.ts';

/**
 * The decimal digits of a flag value as a number, else NaN. `Number` alone
 * reads `''` and `' '` as 0 and takes `0x10` and `1e3`, so an unset
 * `--retries "$RETRIES"` would turn retries off instead of failing.
 */
function integerOf(value: string): number {
  return /^\d+$/u.test(value) ? Number(value) : Number.NaN;
}

/** An integer of at least one, for `--max-failures` and `--repeat-each`. */
export function parsePositiveInt(value: string): number {
  const parsed = integerOf(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new InvalidArgumentError('must be a positive integer');
  return parsed;
}

/** A device name or id for `--device`, trimmed; a blank one would name no device. */
export function parseDevice(value: string): string {
  const device = value.trim();
  if (device === '') throw new InvalidArgumentError('must name a simulator, emulator, or phone');
  return device;
}

/** Shape check only; the config resolver applies each flag's bounds. */
export function parseNonNegativeInt(value: string): number {
  const parsed = integerOf(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new InvalidArgumentError('must be a nonnegative integer');
  }
  return parsed;
}

/**
 * A regular expression for `--grep` and `--grep-invert`, accumulated: the
 * bare pattern (`checkout`), or `/pattern/flags` for flags (`/checkout/i`).
 * A pattern that does not compile is a usage error.
 */
function parsePattern(value: string, previous: RegExp[] = []): RegExp[] {
  try {
    return [...previous, compileTitlePattern(value)];
  } catch (cause) {
    throw new InvalidArgumentError(cause instanceof Error ? cause.message : String(cause));
  }
}

/** `index/total` for `--shard`, both counted from 1, the index within the total. */
function parseShard(value: string): Shard {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value);
  const index = match === null ? Number.NaN : Number(match[1]);
  const total = match === null ? Number.NaN : Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) {
    throw new InvalidArgumentError('must be index/total, such as 2/3, with the index from 1 through the total');
  }
  return { index, total };
}

/** An integer inside a closed range, for the explore budgets, `--max-duration`, and the timeout overrides. */
export function parseBoundedInt(bounds: { readonly min: number; readonly max: number }): (value: string) => number {
  return (value) => {
    const parsed = integerOf(value);
    if (!Number.isSafeInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
      throw new InvalidArgumentError(`must be an integer from ${bounds.min} through ${bounds.max}`);
    }
    return parsed;
  };
}

/** Free text for `e2e feedback`: trimmed, never blank, at most `limit` characters. */
export function parseText(limit: number): (value: string) => string {
  return (value) => {
    const text = value.trim();
    if (text === '') throw new InvalidArgumentError('must not be empty');
    const length = [...text].length;
    if (length > limit) throw new InvalidArgumentError(`must be at most ${limit} characters, got ${length}`);
    return text;
  };
}

/** An e2e error code for `e2e feedback --error-code`: upper-case words joined by underscores. */
export function parseErrorCode(value: string): string {
  const code = value.trim();
  if (!/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/u.test(code) || code.length > ERROR_CODE_LIMIT) {
    throw new InvalidArgumentError(`must be an e2e error code such as LOCATOR_AMBIGUOUS, at most ${ERROR_CODE_LIMIT} characters`);
  }
  return code;
}

export const FILES_DESCRIPTION =
  'test files, directories, or globs relative to the project root; a bare file name (signup.e2e.ts, signup) or a trailing part of the path (agent/signup.e2e.ts) also selects the file, and file:line (tests/signup.e2e.ts:12) selects the test declared at that line';

/**
 * A flag commander took for a file because a `--` came before it, which is
 * what a package manager forwards from `pnpm test:e2e -- --headed`. Left
 * alone, the flag is dropped and the run goes on without it, so the action
 * fails as a usage error naming the command that keeps the flag a flag: the
 * whole tail from the first such value, so option values stay with their
 * option. A dash-prefixed name that exists is a file, as it always was.
 */
export function rejectForwardedFlags(command: Command, files: readonly string[]): void {
  const cwd = process.cwd();
  const first = files.findIndex((value) => value.startsWith('-') && !existsSync(resolvePath(cwd, value)));
  if (first === -1) return;
  const tail = files.slice(first).join(' ');
  const manager = detectPackageManager(cwd);
  const forwarded = `${runScriptCommand(manager, 'test:e2e')} -- ${tail}`;
  const direct = execCommand(manager, `e2e ${command.name()} ${tail}`);
  command.error(
    `error: "${files[first]}" is a flag, not a test file. It arrived as a file because a "--" came before it; "${forwarded}" reaches e2e as "${command.name()} -- ${tail}" when the package manager forwards the separator. Run the CLI directly instead: ${direct}`,
    { exitCode: 2 },
  );
}

/** Reporter ids, comma-separated. */
export function parseReporters(value: string): BuiltinReporter[] {
  const ids = parseList(value);
  if (ids.length === 0) throw new InvalidArgumentError('must name at least one reporter');
  return ids.map((id) => {
    if (!isBuiltinReporter(id)) {
      throw new InvalidArgumentError(`unknown reporter "${id}"; expected ${BUILTIN_REPORTERS.join(', ')}`);
    }
    return id;
  });
}

/**
 * The parser of `--trace [mode]` or `--video [mode]`: a bare flag is `on`.
 * An optional value is greedy, so a test file after the flag would be read
 * as the mode; one that is not a mode is refused with the way to write it.
 */
export function parseRecordingMode(flag: '--trace' | '--video'): (value: string) => RecordingMode {
  return (value) => {
    if (!isRecordingMode(value)) {
      const legacy = flag === '--trace' ? legacyTraceSpelling(value) : undefined;
      throw new InvalidArgumentError(
        legacy === undefined
          ? `expected a mode (${RECORDING_MODES.join(', ')}), got "${value}"; write ${flag}=<mode>, or put test files before ${flag}`
          : `"${value}" is the old spelling of ${flag} ${legacy.mode}; the modes are ${RECORDING_MODES.join(', ')}`,
      );
    }
    return value;
  };
}

/** The mode `--trace [mode]` or `--video [mode]` parsed to: `on` for the bare flag, undefined when it was not given. */
export function recordingOption(value: RecordingMode | true | undefined): RecordingMode | undefined {
  return value === true ? 'on' : value;
}

const TAG_MODES = ['any', 'all'] as const satisfies readonly TagMode[];

/** The selection flags `run` and `list` share, after `--config` and `--target`. */
export function selectionOptions(command: Command): Command {
  return command
    .option(
      '--tag <tags>',
      'only tests carrying these tags, comma-separated or repeated: any of them, or every one with --tag-mode all',
      parseNames('tag'),
    )
    .addOption(new Option('--tag-mode <mode>', 'how several tags combine').choices(TAG_MODES).default('any'))
    .option('--exclude-tag <tags>', 'leave out tests carrying any of these tags, comma-separated or repeated', parseNames('tag'))
    .option('--grep <pattern>', 'only tests whose title matches the regular expression (describe titles and test title, space-joined); repeat for alternatives', parsePattern)
    .option('--grep-invert <pattern>', 'leave out tests whose title matches the regular expression; repeat for alternatives', parsePattern)
    .option('--changed-since <ref>', 'run the configured test filters on what differs from the merge base of this git ref, such as origin/main, uncommitted and untracked files included')
    .option('--since-last-run', 'leave out every test that has passed since the last file change; runs with this flag keep the record')
    .option('--last-failed', 'only the tests the previous run did not pass, read from <output>/report.json')
    .option('--shard <index/total>', 'one contiguous slice of the selected tests, such as 2/3; serial groups stay together', parseShard)
    .option('--pass-with-no-tests', 'exit 0 on an empty selection instead of NO_TESTS');
}

/** The values the shared selection flags parse to. */
export interface SelectionFlagValues {
  tag?: string[];
  tagMode: TagMode;
  excludeTag?: string[];
  grep?: RegExp[];
  grepInvert?: RegExp[];
  changedSince?: string;
  sinceLastRun?: boolean;
  lastFailed?: boolean;
  shard?: Shard;
  passWithNoTests?: boolean;
}

/** The shared selection flags as the runner's options. */
export function selectionRunOptions(
  options: SelectionFlagValues,
): Pick<RunOptions, 'tags' | 'tagMode' | 'excludeTags' | 'grep' | 'grepInvert' | 'changedSince' | 'sinceLastRun' | 'lastFailed' | 'shard' | 'passWithNoTests'> {
  return {
    tags: options.tag,
    tagMode: options.tagMode,
    excludeTags: options.excludeTag,
    grep: options.grep,
    grepInvert: options.grepInvert,
    changedSince: options.changedSince,
    sinceLastRun: options.sinceLastRun,
    lastFailed: options.lastFailed,
    shard: options.shard,
    passWithNoTests: options.passWithNoTests,
  };
}

export const LIST_REPORTERS = ['list', 'json'] as const;
export type ListReporter = (typeof LIST_REPORTERS)[number];

/**
 * One `e2e list` line: `file › title [target] #tag`, with the skip reason
 * when there is one, or the test filter that left the pair out and why.
 * Titles, tags, and a filter's reason are bounded like every untrusted field.
 */
export function formatListedPair(pair: ListedPair): string {
  const tags = pair.tags.map((tag) => ` #${bounded(tag)}`).join('');
  const line = `${pair.file} › ${pair.titlePath.map(bounded).join(' › ')} [${pair.target}]${tags}`;
  if (pair.filter !== undefined) return `${line} (left out by ${pair.filter}: ${bounded(pair.reason ?? '')})`;
  return pair.disposition === 'skip' ? `${line} (skipped: ${pair.reason ?? 'skipped'})` : line;
}

/** `explore` exits as `run` does; only what a pass and a failure mean differs. */
const EXPLORE_EXIT_MEANINGS: Readonly<Record<string, string>> = {
  '0': 'the exploration ran and reported no issue (warnings do not count), or --changed-since found nothing a user can see',
  '1': 'at least one issue was reported, or nothing could be explored',
};
export const EXPLORE_EXIT_CODES = EXIT_CODES.map(([code, meaning]) => [code, EXPLORE_EXIT_MEANINGS[code] ?? meaning] as const);

export function exitCodesSection(codes: readonly (readonly [code: string, meaning: string])[]): string {
  return helpSection(
    'Exit codes:',
    codes.map(([code, meaning]) => `${pc.cyan(code.padEnd(3))}  ${meaning}`),
  );
}

/** `run`, `cache ls`: the command path below the root, as the session event names it. */
export function commandPath(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current !== null && current.parent !== null; current = current.parent) {
    names.unshift(current.name());
  }
  return names.join(' ');
}

/**
 * The long names of the flags given on the command line: a closed set, never
 * their values. Of a `--x`/`--no-x` pair, which share one value, only the one
 * that set it.
 */
export function usedFlags(command: Command): string[] {
  return command.options
    .flatMap((option) =>
      option.long !== undefined &&
      command.getOptionValueSource(option.attributeName()) === 'cli' &&
      option.negate === (command.getOptionValue(option.attributeName()) === false)
        ? [option.long]
        : [],
    )
    .toSorted();
}

/**
 * Where `--watch` cannot work: CI, where a process that never exits on its
 * own hangs the job, and the json reporter, whose stdout is one document.
 */
export function rejectWatchIn(command: Command, reporters: readonly BuiltinReporter[] | undefined): void {
  if (isCiMode(process.env)) {
    command.error('error: --watch is for a terminal: it never exits on its own, so it is refused in CI (CI is set)', { exitCode: 2 });
  }
  if (reporters?.includes('json') === true) {
    command.error('error: --watch cannot be combined with --reporter json: the json reporter writes one document to stdout', { exitCode: 2 });
  }
}

/**
 * Where `--step` cannot work: it waits at every step, so not in CI; its
 * prompt is one at a time, so one worker; and it cannot share the keyboard
 * with `--watch`. Beside the json reporter it needs a terminal, on stderr
 * too, where the prompt is: commands that step the run would print the
 * report among the steps. The runner
 * refuses the same for a json reporter the config sets.
 */
export function rejectStepIn(command: Command, options: { watch?: boolean; workers?: number; reporter?: readonly BuiltinReporter[] }): void {
  const refuse = (why: string): never => command.error(`error: --step ${why}`, { exitCode: 2 });
  if (isCiMode(process.env)) refuse('waits at every step, so it is refused in CI (CI is set)');
  if (options.watch === true) refuse('cannot be combined with --watch: both read the keyboard');
  if (options.workers !== undefined && options.workers > 1) refuse('runs one test at a time, so it cannot be combined with --workers above 1');
  if (options.reporter?.includes('json') === true && !(hasTerminal() && process.stderr.isTTY === true)) {
    refuse('cannot be combined with --reporter json without a terminal on stdin, stdout, and stderr: the prompt is on stderr, and the commands that step the run would print the report among the steps');
  }
}

/** Whether `--step` can read keys: stdin and stdout are both a terminal. Without one, the run steps from later commands (`step-control.ts`). */
export function hasTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}
