import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RELEASED = 'released';
const EXITED = 'exited';
const MULTIPLEX = '--multiplex';
const FIELD_SEP = '\x1f';
const POSIX_SHELL = '/bin/sh';
const TERMINATE_GRACE_MS = 5_000;
const TERMINATE_POLL_MS = 100;

const ENTRY = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './watchdog.ts' : './watchdog.js', import.meta.url));

const POSIX_SCRIPT = [
  'set -f',
  'os=$(uname -s 2>/dev/null || echo unknown)',
  'SEP=$(printf "\\037")',
  'NL="\n"',
  'entries=""',
  'started_at() {',
  '  p="$1"',
  '  if [ "$os" = "Linux" ]; then',
  '    if [ ! -r "/proc/$p/stat" ]; then',
  '      if [ -e "/proc/$p" ]; then echo "__unknown__"; else echo "__gone__"; fi',
  '      return',
  '    fi',
  '    IFS= read -r st < "/proc/$p/stat" 2>/dev/null || {',
  '      if [ -e "/proc/$p" ]; then echo "__unknown__"; else echo "__gone__"; fi',
  '      return',
  '    }',
  '    case "$st" in *") "*) ;; *) echo "__unknown__"; return ;; esac',
  '    rest="${st##*) }"',
  '    old_ifs="$IFS"; IFS=" "; set -- $rest; IFS="$old_ifs"',
  '    if [ "$#" -lt 20 ]; then echo "__unknown__"; return; fi',
  '    shift 19',
  '    if [ -n "${1:-}" ]; then printf "%s\\n" "$1"; else echo "__unknown__"; fi',
  '  else',
  '    out=$(ps -o lstart= -p "$p" 2>/dev/null)',
  '    rc=$?',
  '    if [ "$rc" -eq 0 ] && [ -n "$out" ]; then',
  '      out=$(printf "%s\\n" "$out" | sed "s/^[[:space:]]*//;s/[[:space:]]*$//")',
  '    else',
  '      out=""',
  '    fi',
  '    if [ -n "$out" ]; then',
  '      printf "%s\\n" "$out"',
  '    elif [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ]; then',
  '      echo "__gone__"',
  '    else',
  '      echo "__unknown__"',
  '    fi',
  '  fi',
  '}',
  'stop_pid() {',
  '  p="$1"; started="$2"',
  '  now=$(started_at "$p")',
  '  if [ "$now" = "$started" ] && kill -TERM -"$p" 2>/dev/null; then',
  '    i=0',
  '    while [ "$now" = "$started" ] && [ "$i" -lt 50 ]; do',
  '      sleep 0.1 2>/dev/null || sleep 1',
  '      next=$(started_at "$p")',
  '      if [ -n "$next" ] && [ "$next" != "__unknown__" ]; then now="$next"; fi',
  '      i=$((i + 1))',
  '    done',
  '  fi',
  '  if [ "$now" = "$started" ] || [ "$now" = "__gone__" ]; then',
  '    kill -KILL -"$p" 2>/dev/null || true',
  '  fi',
  '}',
  'update_entries() {',
  '  target="$1"; action="$2"; next=""; cur="$entries"',
  '  while [ -n "$cur" ]; do',
  '    ln="${cur%%"$NL"*}"',
  '    case "$cur" in *"$NL"*) cur="${cur#*"$NL"}" ;; *) cur="" ;; esac',
  '    [ -z "$ln" ] && continue',
  '    eid="${ln%%"$SEP"*}"; er="${ln#*"$SEP"}"',
  '    if [ "$eid" = "$target" ]; then',
  '      if [ "$action" = "exited" ]; then',
  '        epid="${er%%"$SEP"*}"; er="${er#*"$SEP"}"',
  '        est="${er%%"$SEP"*}"; er="${er#*"$SEP"}"',
  '        er="${er#*"$SEP"}"',
  '        next="${next}${eid}${SEP}${epid}${SEP}${est}${SEP}1${SEP}${er}${NL}"',
  '      fi',
  '    else',
  '      next="${next}${ln}${NL}"',
  '    fi',
  '  done',
  '  entries="$next"',
  '}',
  'while IFS= read -r line; do',
  '  cmd="${line%%"$SEP"*}"; rest="${line#*"$SEP"}"',
  '  case "$cmd" in',
  '    watch)',
  '      id="${rest%%"$SEP"*}"; rest="${rest#*"$SEP"}"',
  '      pid="${rest%%"$SEP"*}"; dir="${rest#*"$SEP"}"',
  '      started=""',
  '      if [ "$pid" != "0" ]; then',
  '        s=$(started_at "$pid")',
  '        if [ "$s" != "__gone__" ] && [ "$s" != "__unknown__" ]; then started="$s"; fi',
  '      fi',
  '      entries="${entries}${id}${SEP}${pid}${SEP}${started}${SEP}0${SEP}${dir}${NL}"',
  '      ;;',
  '    exited) update_entries "$rest" exited ;;',
  '    release) update_entries "$rest" release ;;',
  '  esac',
  'done',
  'cur="$entries"',
  'while [ -n "$cur" ]; do',
  '  ln="${cur%%"$NL"*}"',
  '  case "$cur" in *"$NL"*) cur="${cur#*"$NL"}" ;; *) cur="" ;; esac',
  '  [ -z "$ln" ] && continue',
  '  eid="${ln%%"$SEP"*}"; er="${ln#*"$SEP"}"',
  '  epid="${er%%"$SEP"*}"; er="${er#*"$SEP"}"',
  '  est="${er%%"$SEP"*}"; er="${er#*"$SEP"}"',
  '  eex="${er%%"$SEP"*}"',
  '  if [ "$eex" != "1" ] && [ "$epid" != "0" ] && [ -n "$est" ]; then',
  '    stop_pid "$epid" "$est"',
  '  fi',
  'done',
  'cur="$entries"',
  'while [ -n "$cur" ]; do',
  '  ln="${cur%%"$NL"*}"',
  '  case "$cur" in *"$NL"*) cur="${cur#*"$NL"}" ;; *) cur="" ;; esac',
  '  [ -z "$ln" ] && continue',
  '  eid="${ln%%"$SEP"*}"; er="${ln#*"$SEP"}"',
  '  epid="${er%%"$SEP"*}"; er="${er#*"$SEP"}"',
  '  est="${er%%"$SEP"*}"; er="${er#*"$SEP"}"',
  '  eex="${er%%"$SEP"*}"; edir="${er#*"$SEP"}"',
  '  if [ -n "$edir" ]; then',
  '    tries=0',
  '    while [ "$tries" -lt 10 ]; do',
  '      rm -rf -- "$edir" 2>/dev/null || true',
  '      if [ ! -e "$edir" ] && [ ! -L "$edir" ]; then break; fi',
  '      sleep 0.2 2>/dev/null || sleep 1',
  '      tries=$((tries + 1))',
  '    done',
  '  fi',
  'done',
  'exit 0',
].join('\n');

export interface Watchdog {
  exited(): void;
  release(): void;
}

interface SharedDaemon {
  readonly mode: 'posix' | 'node';
  readonly child: ChildProcess;
  active: number;
}

let sharedPosix: SharedDaemon | undefined;
let sharedNode: SharedDaemon | undefined;
let nextWatchId = 1;
const hasPosixShell = process.platform !== 'win32' && existsSync(POSIX_SHELL);

function canUsePosix(directory: string | undefined): boolean {
  if (!hasPosixShell) return false;
  return directory === undefined || (!directory.includes('\0') && !directory.includes(FIELD_SEP) && !directory.includes('\r') && !directory.includes('\n'));
}

function acquireDaemon(mode: 'posix' | 'node'): SharedDaemon {
  const existing = mode === 'posix' ? sharedPosix : sharedNode;
  if (existing !== undefined && existing.child.exitCode === null && existing.child.signalCode === null && existing.child.stdin?.writable === true) {
    return existing;
  }
  const child: ChildProcess = mode === 'posix'
    ? spawn(POSIX_SHELL, ['-c', POSIX_SCRIPT], { stdio: ['pipe', 'ignore', 'ignore'], detached: true })
    : spawn(process.execPath, [ENTRY, MULTIPLEX], { stdio: ['pipe', 'ignore', 'ignore'], detached: process.platform !== 'win32', windowsHide: true });
  const daemon: SharedDaemon = { mode, child, active: 0 };
  const clear = (): void => {
    if (mode === 'posix' && sharedPosix === daemon) sharedPosix = undefined;
    if (mode === 'node' && sharedNode === daemon) sharedNode = undefined;
  };
  child.on('error', clear);
  child.once('exit', clear);
  child.stdin?.on('error', clear);
  if (mode === 'posix') sharedPosix = daemon;
  else sharedNode = daemon;
  return daemon;
}

function writeDaemon(daemon: SharedDaemon, line: string): void {
  if (daemon.child.stdin?.writable === true) daemon.child.stdin.write(`${line}\n`);
}

export function startWatchdog(pid: number | undefined, directory: string | undefined): Watchdog {
  const mode = canUsePosix(directory) ? 'posix' : 'node';
  const daemon = acquireDaemon(mode);
  const id = nextWatchId++;
  daemon.active += 1;
  if (mode === 'posix') {
    writeDaemon(daemon, `watch${FIELD_SEP}${id}${FIELD_SEP}${pid ?? 0}${FIELD_SEP}${directory ?? ''}`);
  } else {
    writeDaemon(daemon, JSON.stringify({ op: 'watch', id, pid: pid ?? 0, ...(directory === undefined ? {} : { directory }) }));
  }
  let markedExited = false;
  let released = false;
  return {
    exited: () => {
      if (markedExited || released) return;
      markedExited = true;
      writeDaemon(daemon, mode === 'posix' ? `exited${FIELD_SEP}${id}` : JSON.stringify({ op: 'exited', id }));
    },
    release: () => {
      if (released) return;
      released = true;
      writeDaemon(daemon, mode === 'posix' ? `release${FIELD_SEP}${id}` : JSON.stringify({ op: 'release', id }));
      daemon.active -= 1;
      if (daemon.active <= 0) {
        if (mode === 'posix' && sharedPosix === daemon) sharedPosix = undefined;
        if (mode === 'node' && sharedNode === daemon) sharedNode = undefined;
        daemon.child.stdin?.end();
      }
    },
  };
}

type ProcessStart = { readonly state: 'running'; readonly started: string } | { readonly state: 'gone' } | { readonly state: 'unknown' };

function startedAt(pid: number): ProcessStart {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      return started ? { state: 'running', started } : { state: 'unknown' };
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? { state: 'gone' } : { state: 'unknown' };
    }
  }
  const options = { encoding: 'utf8', timeout: 5_000, windowsHide: true } as const;
  const answer = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`], options)
    : spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], options);
  if (answer.error !== undefined || answer.status === null) return { state: 'unknown' };
  const started = answer.status === 0 ? answer.stdout.trim() : '';
  if (started !== '') return { state: 'running', started };
  if (process.platform !== 'win32' && (answer.status === 0 || answer.status === 1)) return { state: 'gone' };
  return { state: 'unknown' };
}

export function killGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL' = 'SIGKILL'): boolean {
  if (process.platform === 'win32') {
    return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5_000 }).status === 0;
  }
  try {
    return process.kill(-pid, signal);
  } catch {
    return false;
  }
}

async function stop(pid: number, started: string): Promise<void> {
  const owned = (now: ProcessStart): boolean => now.state === 'running' && now.started === started;
  let now = startedAt(pid);
  if (owned(now) && process.platform !== 'win32' && killGroup(pid, 'SIGTERM')) {
    const deadline = Date.now() + TERMINATE_GRACE_MS;
    while (owned(now) && Date.now() < deadline) {
      await delay(TERMINATE_POLL_MS);
      const next = startedAt(pid);
      if (next.state !== 'unknown') now = next;
    }
  }
  if (owned(now) || (process.platform !== 'win32' && now.state === 'gone')) killGroup(pid);
}

interface WatchedEntry {
  readonly pid: number;
  readonly started: string | undefined;
  readonly directory: string | undefined;
  exited: boolean;
}

type MultiplexMessage =
  | { readonly op: 'watch'; readonly id: number; readonly pid: number; readonly directory?: string }
  | { readonly op: 'exited'; readonly id: number }
  | { readonly op: 'release'; readonly id: number };

function parseMultiplexMessage(value: unknown): MultiplexMessage | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { op, id, pid, directory } = record;
  if (typeof id !== 'number' || !Number.isInteger(id)) return undefined;
  if (op === 'exited' || op === 'release') return { op, id };
  if (op === 'watch') {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 0) return undefined;
    if (directory !== undefined && typeof directory !== 'string') return undefined;
    return directory === undefined ? { op, id, pid } : { op, id, pid, directory };
  }
  return undefined;
}

function watchMultiplex(): void {
  const entries = new Map<number, WatchedEntry>();
  let heard = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    heard += chunk;
    const lines = heard.split('\n');
    heard = lines.pop() ?? '';
    for (const line of lines) {
      if (line === '') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const message = parseMultiplexMessage(parsed);
      if (message === undefined) continue;
      if (message.op === 'watch') {
        const initial = message.pid === 0 ? undefined : startedAt(message.pid);
        entries.set(message.id, {
          pid: message.pid,
          started: initial?.state === 'running' ? initial.started : undefined,
          directory: message.directory,
          exited: false,
        });
      } else if (message.op === 'exited') {
        const entry = entries.get(message.id);
        if (entry !== undefined) entry.exited = true;
      } else if (message.op === 'release') {
        entries.delete(message.id);
      }
    }
  });
  let done = false;
  const finish = async (): Promise<void> => {
    if (done) return;
    done = true;
    for (const entry of entries.values()) {
      if (!entry.exited && entry.started !== undefined) {
        try {
          await stop(entry.pid, entry.started);
        } catch {}
      }
    }
    for (const entry of entries.values()) {
      if (entry.directory !== undefined) {
        try {
          rmSync(entry.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {}
      }
    }
    process.exit(0);
  };
  process.stdin.once('end', () => void finish());
  process.stdin.once('error', () => void finish());
  process.stdin.resume();
}

function watch(pid: number, directory: string | undefined): void {
  const initial = pid === 0 ? undefined : startedAt(pid);
  const browserStarted = initial?.state === 'running' ? initial.started : undefined;
  let released = false;
  let exited = false;
  let heard = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    heard += chunk;
    const lines = heard.split('\n');
    heard = lines.pop() ?? '';
    for (const line of lines) {
      if (line === RELEASED) released = true;
      if (line === EXITED) exited = true;
    }
  });
  let done = false;
  const finish = async (): Promise<void> => {
    if (done) return;
    done = true;
    if (!released) {
      if (!exited && browserStarted !== undefined) await stop(pid, browserStarted);
      if (directory !== undefined) rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    process.exit(0);
  };
  process.stdin.once('end', () => void finish());
  process.stdin.once('error', () => void finish());
  process.stdin.resume();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === MULTIPLEX) {
    watchMultiplex();
  } else {
    const pid = Number(process.argv[2]);
    const directory = process.argv[3];
    if (!Number.isInteger(pid) || pid < 0 || directory === '') process.exit(2);
    watch(pid, directory);
  }
}
