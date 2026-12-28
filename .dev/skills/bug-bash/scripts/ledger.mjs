#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const fields = ['area', 'title', 'severity', 'proof', 'steps', 'expected', 'actual', 'source', 'repro', 'evidence'];
const usage = `Usage: node .dev/skills/bug-bash/scripts/ledger.mjs <command>
  start [--count N] [--duration 45s|30m|1h] [--until TEXT] [--workers N] [--scope NAME]
  status RUN
  accept RUN REVIEWED.jsonl
  finish RUN [--reason TEXT]`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trimEnd();
}

function write(path, text) {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
}

function jsonLines(rows) {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join('');
}

function readJsonLines(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function csv(columns, rows) {
  const cell = (value) => {
    const text = /^\s*[=+@-]/u.test(String(value)) ? `'${value}` : String(value);
    return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const records = rows.map((row) => columns.map((key) => cell(row[key])).join(','));
  return `\uFEFF${[columns.join(','), ...records, ''].join('\r\n')}`;
}

function positive(value) {
  check(/^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value)), 'Use positive integer limits');
  return Number(value);
}

function seconds(value) {
  const match = /^([1-9]\d*)([smh])$/u.exec(value);
  check(match, 'Use a positive duration such as 45s, 30m or 1h');
  return positive(match[1]) * { s: 1, m: 60, h: 3600 }[match[2]];
}

function start({ count, duration, until, workers = '8', scope = 'repository' }) {
  check(existsSync('packages/e2e/package.json'), 'Run from the e2e-inc/e2e repository root');
  check(until === undefined || until.trim(), 'Describe the stop condition');
  if (count === undefined && duration === undefined && until === undefined) {
    count = '50';
    duration = '1h';
  }
  const started = Date.now() / 1000;
  const state = {
    revision: git('rev-parse', 'HEAD'),
    scope,
    workers: positive(workers),
    count: count === undefined ? null : positive(count),
    until: until?.trim() ?? null,
    started,
    deadline: duration === undefined ? null : started + seconds(duration),
    findings: [],
    stopped: null,
  };
  const base = process.cwd().includes(`${sep}.t3${sep}worktrees${sep}`) ? resolve('.t3-tmp') : tmpdir();
  mkdirSync(base, { recursive: true });
  const date = new Date(started * 1000).toISOString().slice(0, 10).replaceAll('-', '');
  const run = mkdtempSync(join(base, `bug-bash-${date}-`));
  mkdirSync(join(run, 'workers'));
  mkdirSync(join(run, 'repro'));
  state.run = basename(run);
  write(join(run, 'run.json'), JSON.stringify(state));
  return run;
}

function stopReason(state, now) {
  if (state.stopped) return state.stopped;
  if (state.deadline !== null && now >= state.deadline) return 'time';
  if (state.count !== null && state.findings.length >= state.count) return 'count';
  return null;
}

function review(row, tracked) {
  const item = {};
  for (const field of fields) {
    if (field === 'severity') continue;
    check(typeof row[field] === 'string' && row[field].trim(), `Missing or empty ${field}`);
    item[field] = row[field].trim();
  }
  check(Number.isInteger(row.severity) && row.severity >= 1 && row.severity <= 5, 'Use severity 1 to 5');
  item.severity = row.severity;
  check(/^(test|cli)$/iu.test(item.proof), 'Require a reproduced Test or CLI observation');
  item.proof = item.proof.toLowerCase() === 'cli' ? 'CLI' : 'Test';
  check(/^[^\r\n]{1,200}$/u.test(item.title), 'Use a concise single-line title');
  check(/^[a-z][a-z0-9-]*$/u.test(item.area), 'Use a lowercase area slug such as core or web');
  const source = /^(.+):(\d+)$/u.exec(item.source);
  check(
    source && tracked.has(source[1]) && realpathSync(source[1]).startsWith(process.cwd() + sep),
    'Use a tracked repository file and line number',
  );
  const content = readFileSync(source[1], 'utf8');
  const lineCount = content.split(/\r\n?|\n/u).length - Number(/[\r\n]$/u.test(content));
  check(Number(source[2]) > 0 && Number(source[2]) <= lineCount, 'Bad source line');
  const privateText = /\/Users\/|\/home\/[^/\s]+\/|bearer\s+[\w.-]{12,}|-----BEGIN .*PRIVATE KEY|\beyJ[\w-]{15,}\.|\bsk-[\w-]{20,}/imu;
  check(!Object.values(item).some((value) => privateText.test(String(value))), 'Remove private paths or credentials before accepting');
  return item;
}

function titleKey(item) {
  return `${item.area}:${item.title.toLowerCase().replace(/\s+/gu, ' ')}`;
}

function accept(state, input) {
  check(!state.stopped, 'The register is frozen');
  check(git('rev-parse', 'HEAD') === state.revision, 'Checkout changed during discovery');
  const tracked = new Set(git('ls-files', '-z').split('\0'));
  const titles = new Set(state.findings.map(titleKey));
  const added = [];
  const skipped = [];
  for (const row of readJsonLines(input)) {
    if (stopReason(state, Date.now() / 1000)) break;
    const item = review(row, tracked);
    const key = titleKey(item);
    if (titles.has(key)) {
      skipped.push(item.title);
      continue;
    }
    titles.add(key);
    item.id = `BB-${String(state.findings.length + 1).padStart(3, '0')}`;
    state.findings.push(item);
    added.push(item.id);
    state.stopped = stopReason(state, Date.now() / 1000);
  }
  return { added, skipped };
}

function exportResults(run, state) {
  const rows = state.findings;
  write(join(run, 'findings.jsonl'), jsonLines(rows));
  write(join(run, 'findings.csv'), csv(['id', ...fields], rows));
  const minutes = Math.round((Date.now() / 1000 - state.started) / 60);
  const summary = [
    `# Bug bash: ${state.scope}`,
    '',
    `${rows.length} findings · stopped by ${state.stopped} · ${minutes} min · \`${state.revision}\``,
    '',
  ];
  for (const row of rows.toSorted((a, b) => b.severity - a.severity || a.id.localeCompare(b.id))) {
    summary.push(`## ${row.id} · ${row.area} · ${row.title}`, '', `${row.severity}/5 · ${row.proof} · \`${row.source}\``, '');
    for (const label of ['Steps', 'Expected', 'Actual', 'Repro', 'Evidence']) {
      summary.push(`**${label}:** ${row[label.toLowerCase()]}`, '');
    }
  }
  write(join(run, 'findings.md'), summary.join('\n'));
}

function main([command, ...args]) {
  if (command === '--help' || args.includes('--help')) return usage;
  const commands = {
    start: ['count', 'duration', 'until', 'workers', 'scope'],
    status: [],
    accept: [],
    finish: ['reason'],
  };
  check(Object.hasOwn(commands, command), usage);
  const options = Object.fromEntries(commands[command].map((key) => [key, { type: 'string' }]));
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const expected = { start: 0, status: 1, accept: 2, finish: 1 }[command];
  check(positionals.length === expected, usage);
  check(realpathSync(git('rev-parse', '--show-toplevel')) === realpathSync(process.cwd()), 'Run from the repository root');
  if (command === 'start') return start(values);
  const [run, input] = positionals;
  const path = join(run, 'run.json');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const info = {};
  if (command === 'accept') Object.assign(info, accept(state, input));
  if (command === 'finish') {
    state.stopped = stopReason(state, Date.now() / 1000) ?? values.reason?.trim();
    check(state.stopped, 'Supply --reason when stopping before a limit fires');
    state.frozen = true;
  }
  if (command !== 'status') write(path, JSON.stringify(state));
  if (command === 'finish') exportResults(run, state);
  const now = Date.now() / 1000;
  const { findings, ...rest } = state;
  Object.assign(info, rest, { accepted: findings.length, stop: stopReason(state, now) });
  if (state.deadline !== null) {
    info.deadlineUTC = new Date(state.deadline * 1000).toISOString().replace(/\.\d{3}Z$/u, 'Z');
    info.secondsLeft = Math.max(0, Math.floor(state.deadline - now));
  }
  return info;
}

try {
  const result = main(process.argv.slice(2));
  console.log(typeof result === 'string' ? result : JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
