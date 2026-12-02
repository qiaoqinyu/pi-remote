import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { StringEnum, type JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { ControlDir, remoteExec, succeeded, type ExecResult } from "./ssh.ts";
import { jobRenderers, type JobDetails, type JobState } from "./render.ts";
import { checkAlias, remotePath, shQuote, validateTimeout } from "./script.ts";
import { SYNC_MODES, type SyncMode } from "./rsync.ts";
import {
  checkDestination,
  preflightCommand,
  preflightReport,
  resolveDestination,
  transferCommand,
  type TransferPlan,
} from "./transfer.ts";

type Backend = "slurm" | "process";
export interface Job {
  id: string;
  host: string;
  name: string;
  backend: Backend;
  /** What the job is for, as given at submit. */
  note?: string;
  /** ISO time of submission. Records from before 0.5.0 have none. */
  created?: string;
}
type Action = "status" | "logs" | "cancel" | "wait";

/** A failed remote call, kept together with what it says about the host and the cwd. */
class RemoteExecFailure extends Error {
  readonly result: ExecResult;

  constructor(message: string, result: ExecResult) {
    super(message);
    this.result = result;
  }
}

/** Per-action inputs of `jobCommand`; each action reads only its own fields. */
export interface JobOptions {
  /** submit: a log file the command writes itself; `logs` then reads it first. */
  log?: string;
  /** logs: how many lines to return. */
  lines?: number;
  /** logs: keep only lines that match this Python regular expression. */
  pattern?: string;
  /** logs: byte offset to continue from, as reported by an earlier call. */
  offset?: number;
  /** wait: seconds before giving up on a job that is still running. */
  timeout?: number;
}

/** The command is kept for reference only; a long one must not double the submit script. */
const META_INPUT_CHARS = 8192;
const UUID_PATTERN = /^[a-f0-9-]{36}$/;

export const DEFAULT_LOG_LINES = 100;
export const MAX_LOG_LINES = 2000;

export const DEFAULT_WAIT_SECONDS = 300;

const worker = `import os,signal,subprocess,sys,time
d, command = sys.argv[1:]
def stamp(name):
    with open(d+'/'+name+'.tmp','w') as f: print(int(time.time()),time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),file=f)
    os.replace(d+'/'+name+'.tmp',d+'/'+name)
p = subprocess.Popen(['bash','-c',command],start_new_session=True)
stamp('started')
cancelled = False
while p.poll() is None:
    if os.path.exists(d+'/cancel'):
        cancelled = True
        try:
            os.killpg(p.pid,signal.SIGTERM)
            time.sleep(1)
            os.killpg(p.pid,signal.SIGKILL)
        # macOS answers EPERM, not ESRCH, when only a zombie is left in the group.
        except (ProcessLookupError, PermissionError): pass
        break
    time.sleep(0.5)
code=p.wait()
stamp('ended')
with open(d+'/result.tmp','w') as f: print('cancelled' if cancelled else ('completed' if code==0 else 'failed'),code,file=f)
os.replace(d+'/result.tmp',d+'/result')`;

/**
 * Reads a job's logs on the remote host: `argv` is the job directory, the line
 * count, an optional byte offset and an optional pattern.
 *
 * Without an offset it returns the newest lines. With one it returns the lines
 * after that offset, oldest first, and never a line that is still being written,
 * so a caller that passes each reported offset back sees every line exactly once.
 * The main log is the file named at submit, otherwise `output.log`; an offset
 * applies to the main log only.
 */
const LOG_READER = String.raw`import os, re, sys
from collections import deque
d, lines, offset, pattern = sys.argv[1:5]
lines = int(lines)
offset = int(offset) if offset else None
try:
    rx = re.compile(pattern) if pattern else None
except re.error as e:
    sys.exit('pi-remote: invalid pattern: %s' % e)
# The answer has to fit a tool result; beyond that the caller pages with offset.
BUDGET = 40000
# Only the tail is read, one window at a time, so a multi-gigabyte log stays cheap.
WINDOW = 8 << 20
# A pattern that matches nothing must not read a whole multi-gigabyte log.
SCAN = 64 << 20

def shown(raw):
    # A progress bar rewrites one line with carriage returns; keep its latest state.
    text = raw.rstrip(b'\r\n').split(b'\r')[-1].decode('utf-8', 'replace')
    if len(text) > 2000:
        text = text[:2000] + ' [line cut, %d more characters]' % (len(text) - 2000)
    return text

def keep(text):
    return rx is None or rx.search(text) is not None

def tail(f, size):
    out = deque(maxlen=lines)
    # End of the last complete line: a trailing line without a newline is shown, but
    # the next offset must not stop inside it.
    start = max(0, size - WINDOW)
    f.seek(start)
    data = f.read(size - start)
    cut_at = data.rfind(b'\n')
    nxt = start + cut_at + 1 if cut_at >= 0 else start
    extra = ''
    if rx is None:
        if start:
            data = data[data.find(b'\n') + 1:]
        pieces = data.split(b'\n')
        if pieces[-1] == b'':
            pieces.pop()
        out.extend(shown(raw) for raw in pieces[-lines:])
    else:
        # Newest window first, so the newest matches cost the tail they sit in, not the
        # whole file. A match older than SCAN is not searched for.
        found, pos, scanned = [], size, 0
        while pos > 0 and len(found) < lines and scanned < SCAN:
            window_start = max(0, pos - WINDOW)
            f.seek(window_start)
            chunk = f.read(pos - window_start)
            scanned += len(chunk)
            first = 0
            if window_start:
                newline = chunk.find(b'\n')
                # An empty answer means no complete line starts in this window: either
                # one line spans it, or its only newline is the last byte. Move on to
                # the older window instead of scanning the same bytes again.
                if newline < 0 or newline + 1 >= len(chunk):
                    pos = window_start
                    continue
                first = newline + 1
            pieces = chunk[first:].split(b'\n')
            if pieces[-1] == b'':
                pieces.pop()
            for raw in reversed(pieces):
                if not raw:
                    continue
                text = shown(raw)
                if keep(text):
                    found.append(text)
                    if len(found) >= lines:
                        break
            pos = window_start + first
        if scanned >= SCAN and pos > 0:
            extra = 'searched only the last %d MiB for the pattern' % (scanned >> 20)
        out.extend(reversed(found))
    newest, used, cut = [], 0, False
    for text in reversed(out):
        used += len(text) + 1
        if newest and used > BUDGET:
            cut = True
            break
        newest.append(text)
    return newest[::-1], nxt, False, cut, extra

def forward(f, size):
    f.seek(offset)
    data = f.read(min(WINDOW, size - offset))
    # A trailing carriage return may be the first half of a CRLF or a progress
    # rewrite still in flight. Counting it as a line end would emit an extra
    # empty line when the newline arrives in the next read.
    end = data.rfind(b'\n') + 1
    cr = data.rfind(b'\r') + 1
    if cr > end and cr < len(data):
        end = cr
    if end == 0 and len(data) == WINDOW:
        end = len(data)
    out, used, pos = [], 0, 0
    while pos < end and len(out) < lines and used < BUDGET:
        nl = data.find(b'\n', pos, end)
        stop = end if nl < 0 else nl + 1
        text = shown(data[pos:stop])
        pos = stop
        if keep(text):
            out.append(text)
            used += len(text) + 1
    return out, offset + pos, pos < end or offset + len(data) < size, False, ''

def section(path, label):
    try:
        size = os.path.getsize(path)
        f = open(path, 'rb')
    except OSError as e:
        return None, '[%s: %s]' % (label, e.strerror)
    with f:
        if offset is None:
            out, nxt, more, cut, extra = tail(f, size)
        elif offset > size:
            return size, '[%s: offset %d is past the end (%d bytes). The file was truncated or replaced; read again with offset 0.]' % (label, offset, size)
        else:
            out, nxt, more, cut, extra = forward(f, size)
    note = '; more available' if more else ''
    # Never return fewer lines than asked for without saying why.
    if cut:
        note += '; cut at the size budget after %d lines' % len(out)
    if extra:
        note += '; ' + extra
    foot = '[%s: %d bytes; next offset %d%s]' % (label, size, nxt, note)
    return size, '\n'.join(out + [foot])

custom = None
try:
    with open(d + '/logpath') as f:
        custom = f.read().strip() or None
except OSError:
    pass
files = ([(custom, custom)] if custom else []) + [(d + '/output.log', 'output.log'), (d + '/error.log', 'error.log')]
sections, found = [], False
for index, (path, label) in enumerate(files):
    if index and offset is not None:
        break
    size, text = section(path, label)
    found = found or size is not None
    # Besides the main log, only files that hold something are worth a section.
    if index == 0 or size:
        sections.append((label, text))
if not found:
    sys.exit('pi-remote: no log file exists yet for this job (%s)' % ', '.join(path for path, _ in files))
for label, text in sections:
    if len(sections) > 1:
        print('==> %s <==' % label)
    print(text)`;

/**
 * `status` prints one line whose first words are the state, so `isTerminalState`
 * and older callers read it the same way with or without the timing fields.
 * A worker from before the timing files existed reports the bare state.
 */
const PROCESS_STATUS = `alive() {
  test -r "$d/worker" || return 1
  local pid args; pid=$(cat "$d/worker")
  if test -d /proc/self; then grep -Fzxq -- "$d" "/proc/$pid/cmdline" 2>/dev/null
  else
    # No /proc (macOS, BSD). Not a pipe into grep -q: under pipefail its early exit fails the pipeline.
    args=$(ps -ww -o args= -p "$pid" 2>/dev/null) || return 1
    [[ $args == *"$d"* ]]
  fi
}
status() {
  local state code s0 s1 iso
  if test -f "$d/result"; then
    read -r state code <"$d/result" || true
    if test -r "$d/started" && test -r "$d/ended"; then
      read -r s0 iso <"$d/started" || true
      read -r s1 iso <"$d/ended" || true
      printf '%s %s elapsed=%ss ended=%s\\n' "$state" "$code" "$((s1 - s0))" "$iso"
    else printf '%s %s\\n' "$state" "$code"; fi
  elif alive; then
    if test -r "$d/started"; then
      read -r s0 iso <"$d/started" || true
      printf 'running elapsed=%ss started=%s\\n' "$(($(date +%s) - s0))" "$iso"
    else echo running; fi
  # The worker may have finished between the two checks above.
  elif test -f "$d/result"; then status
  else echo unknown; fi
}
`;

const SLURM_STATUS = `status() {
  local state
  state=$(squeue "$@" -h -j "$jid" -o %T 2>/dev/null) || state=''
  if [[ -z $state ]]; then state=$(sacct "$@" -Xnj "$jid" -o State -P); fi
  printf '%s %s\\n' "$jid" "\${state:-unknown}"
}
`;

/**
 * Poll on the remote side, so one SSH call covers the whole wait.
 * An unreadable state ends the wait too: repeating the query would not improve it.
 */
function waitLoop(backend: Backend, seconds: number): string {
  return `end=$((SECONDS + ${Math.ceil(seconds)}))
stop=" ${STOP_STATES.join(" ")} "
while :; do
  line=$(status "$@")
  # The same reading as isTerminalState: skip a leading job id, uppercase the word.
  word=$(printf '%s\\n' "$line" | awk '{ if ($1 ~ /^[0-9]+$/) print toupper($2); else print toupper($1) }')
  if [[ -n $word ]] && [[ $stop == *" $word "* ]]; then break; fi
  if ((SECONDS >= end)); then break; fi
  # Never sleep past the deadline: the queue is polled slowly, but a short wait stays short.
  left=$((end - SECONDS))
  sleep $((left < ${backend === "process" ? 1 : 10} ? left : ${backend === "process" ? 1 : 10}))
done
printf '%s\\n' "$line"`;
}

export function jobCommand(
  job: Job,
  action: Action | "submit",
  input = "",
  options: JobOptions = {},
) {
  const pre = `set -euo pipefail\numask 077\nd="$HOME/.local/state/pi-remote/jobs/${job.id}"\n`;
  if (action === "submit") {
    // The host keeps its own description of the job, so another machine can find
    // it and take it over without the local record.
    const meta = JSON.stringify({
      id: job.id,
      name: job.name,
      backend: job.backend,
      created: job.created,
      note: job.note,
      log: options.log,
      input:
        input.length > META_INPUT_CHARS
          ? `${input.slice(0, META_INPUT_CHARS)} [cut]`
          : input,
    });
    const setup =
      'mkdir -p -- "${d%/*}"; mkdir -- "$d"\n' +
      `printf '%s\\n' ${shQuote(meta)} >"$d/meta.json"\n` +
      // Stored absolute, because `logs` does not run in the job's directory.
      (options.log
        ? `log=${remotePath(options.log)}\ncase $log in /*) ;; *) log="$PWD/$log" ;; esac\nprintf '%s\\n' "$log" >"$d/logpath"\n`
        : "");
    if (job.backend === "process") {
      return (
        pre +
        setup +
        `nohup python3 -c ${shQuote(worker)} "$d" ${shQuote(input)} </dev/null >"$d/output.log" 2>&1 &\nprintf '%s\\n' "$!" >"$d/worker"`
      );
    }
    // `sbatch --parsable` prints the id without a trailing newline. Capture it, then
    // write the record with one, so `read` in status and cancel sees a complete line.
    return (
      pre +
      setup +
      `id=$(sbatch --parsable --output="$d/output.log" --error="$d/error.log" -- ${remotePath(input)})\nprintf '%s\\n' "$id" >"$d/slurm"\nprintf '%s\\n' "$id"`
    );
  }
  if (action === "logs") {
    const lines = options.lines ?? DEFAULT_LOG_LINES;
    if (!Number.isInteger(lines) || lines < 1 || lines > MAX_LOG_LINES)
      throw new Error(
        `lines must be a whole number from 1 to ${MAX_LOG_LINES}`,
      );
    const offset = options.offset;
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0))
      throw new Error("offset must be a byte count of 0 or more");
    return (
      pre +
      `python3 -c ${shQuote(LOG_READER)} "$d" ${lines} ${shQuote(offset === undefined ? "" : String(offset))} ${shQuote(options.pattern ?? "")}`
    );
  }
  if (job.backend === "slurm") {
    // Positional parameters, not an array: `"${opts[@]}"` on an empty array is an
    // unbound-variable error under `set -u` in bash before 4.4 (RHEL/CentOS 7).
    // `|| true`: read returns 1 for a final line without a newline, which older records
    // still have, and `set -e` would abort before reporting anything useful.
    const id = `IFS=';' read -r jid cluster <"$d/slurm" || true\n[[ \${jid:-} =~ ^[0-9]+$ ]] || { echo "pi-remote: no slurm job id in $d/slurm" >&2; exit 1; }\nset --; if [[ -n \${cluster:-} ]]; then set -- -M "$cluster"; fi\n`;
    if (action === "cancel")
      return pre + id + 'scancel "$@" "$jid"; echo "cancel requested: $jid"';
    return (
      pre +
      id +
      SLURM_STATUS +
      (action === "wait"
        ? waitLoop("slurm", options.timeout ?? DEFAULT_WAIT_SECONDS)
        : 'status "$@"')
    );
  }
  if (action === "cancel") {
    return (
      pre +
      'if test -f "$d/result"; then cat "$d/result"; else touch "$d/cancel"; echo "cancel requested"; fi'
    );
  }
  return (
    pre +
    PROCESS_STATUS +
    (action === "wait"
      ? waitLoop("process", options.timeout ?? DEFAULT_WAIT_SECONDS)
      : "status")
  );
}

/** States after which the job will not run again on its own. */
const TERMINAL_STATES = new Set([
  "BOOT_FAIL",
  "CANCELLED",
  "COMPLETED",
  "DEADLINE",
  "FAILED",
  "NODE_FAIL",
  "OUT_OF_MEMORY",
  "REVOKED",
  "TIMEOUT",
]);

/** One row of `remote_job list`, for codemode callers. */
const JOB_ROW_SCHEMA = Type.Object({
  id: Type.String(),
  name: Type.String(),
  host: Type.String(),
  backend: Type.String(),
  /** The remote state line, as reported. */
  state: Type.String(),
  /** The state word alone, as the table shows it. */
  state_label: Type.String(),
  /** The remote side confirmed the job is over. */
  finished: Type.Boolean(),
  /** The local record exists on this machine. */
  registered_here: Type.Boolean(),
  created: Type.Optional(Type.String()),
  note: Type.Optional(Type.String()),
});

/** Programmatic result of every `remote_job` action; `text` is the model-facing answer. */
const JOB_OUTPUT_SCHEMA = Type.Object({
  action: Type.String(),
  ok: Type.Boolean(),
  text: Type.String(),
  id: Type.Optional(Type.String()),
  host: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  backend: Type.Optional(Type.String()),
  /** transfer: the destination alias. */
  to: Type.Optional(Type.String()),
  /** status, wait and cancel: the remote state line or the finished job's result. */
  state: Type.Optional(Type.String()),
  /** status and wait: the state will not change again. */
  finished: Type.Optional(Type.Boolean()),
  /** logs: the newest lines, with the same footers as the text answer. */
  output: Type.Optional(Type.String()),
  /** logs: the byte offset for the next incremental read. */
  next_offset: Type.Optional(Type.Number()),
  /** forget: how many local records were removed. */
  removed: Type.Optional(Type.Number()),
  /** list: the jobs, newest first. */
  jobs: Type.Optional(Type.Array(JOB_ROW_SCHEMA)),
});

/** The main log's next byte offset from the `[...: N bytes; next offset M]` footer. */
export function logOffset(text: string): number | undefined {
  const match = /^\[.+: \d+ bytes; next offset (\d+)/m.exec(text);
  return match ? Number(match[1]) : undefined;
}

/** A `JobRow` as the codemode schema shows it. */
function structuredRow(row: NonNullable<JobDetails["jobs"]>[number]) {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    backend: row.backend,
    state: row.state,
    state_label: row.label,
    finished: row.kind === "completed" || row.kind === "failed",
    registered_here: !row.foreign,
    ...(row.created ? { created: row.created } : {}),
    ...(row.note ? { note: row.note } : {}),
  };
}

/** States that end a wait: the terminal set every caller shares, plus an unreadable one. */
const STOP_STATES = [...TERMINAL_STATES, "UNKNOWN"];

/**
 * The state word of a status line: the job id is skipped, and a trailing colon from
 * an error such as `unknown: Status request failed` is dropped.
 */
function stateWord(state: string): string {
  const [word] = state
    .trim()
    .replace(/^\d+\s+/, "")
    .split(/\s+/);
  return (word ?? "").replace(/:$/, "").toUpperCase();
}

/** True for a terminal state and for an unreadable one: a wait gains nothing from either. */
export function isFinishedState(state: string): boolean {
  return stateWord(state) === "UNKNOWN" || isTerminalState(state);
}

/**
 * True only when the remote side confirmed that the job is over.
 * Anything unreadable (`unknown`, a failed query) is not finished, and neither is
 * a state that may still be requeued.
 */
export function isTerminalState(state: string): boolean {
  // Slurm status lines start with the job id, and `sacct` appends "CANCELLED by 1234".
  const word = stateWord(state);
  return word !== "" && TERMINAL_STATES.has(word);
}

/** How the renderer colors a status line. */
export function jobState(state: string): JobState {
  const word = stateWord(state);
  if (word === "COMPLETED") return "completed";
  if (isTerminalState(state)) return "failed";
  return word === "UNKNOWN" || word === "" ? "unknown" : "active";
}

/** sshd rejects one argv string beyond 128 KiB, so keep batches well below it. */
const STATUS_BATCH_BYTES = 32 * 1024;

/** One call holds every id in the batch; the state work happens in one Python process. */
function statusCommand(jobs: Job[]): string {
  return `python3 -c ${shQuote(STATUS_READER)} ${jobs.map((job) => shQuote(job.id)).join(" ")}`;
}

/** Group jobs so one SSH call's script stays inside the command size limit. */
function statusBatches(jobs: Job[]): Job[][] {
  const batches: Job[][] = [];
  let current: Job[] = [];
  let bytes = 0;
  for (const job of jobs) {
    const size = job.id.length + 1;
    if (current.length && bytes + size > STATUS_BATCH_BYTES) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(job);
    bytes += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

/**
 * The state of every job in one batch, without one shell process per job:
 * process jobs are read in this interpreter, and Slurm jobs share one squeue
 * and one sacct call per cluster. The output lines keep the shape of the
 * single-job `status` command.
 */
const JOB_STATE_PY = String.raw`import json, os, subprocess, sys, time
root = os.path.expanduser('~/.local/state/pi-remote/jobs')

def read(path):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return None

def stamp(path):
    parts = (read(path) or '').split()
    if len(parts) > 1 and parts[0].isdigit():
        return int(parts[0]), parts[1]
    return None

def result_line(d):
    parts = (read(d + '/result') or '').split()
    if not parts:
        return None
    code = parts[1] if len(parts) > 1 else '0'
    started, ended = stamp(d + '/started'), stamp(d + '/ended')
    if started and ended:
        return '%s %s elapsed=%ds ended=%s' % (parts[0], code, ended[0] - started[0], ended[1])
    return '%s %s' % (parts[0], code)

def running_line(d):
    started = stamp(d + '/started')
    if started:
        return 'running elapsed=%ds started=%s' % (int(time.time()) - started[0], started[1])
    return 'running'

def worker_pid(d):
    pid = (read(d + '/worker') or '').strip()
    return int(pid) if pid.isdigit() else None

def process_states(dirs):
    wanted = {}
    for jid, d in dirs:
        pid = worker_pid(d)
        if pid is not None:
            wanted[jid] = (d, pid)
    alive = set()
    if wanted:
        if os.path.isdir('/proc/self'):
            for jid, (d, pid) in wanted.items():
                try:
                    with open('/proc/%d/cmdline' % pid, 'rb') as f:
                        if os.fsencode(d) in f.read().split(b'\0'):
                            alive.add(jid)
                except OSError:
                    pass
        else:
            # No /proc (macOS, BSD): one ps call for every pid in the batch.
            out = ''
            try:
                out = subprocess.run(['ps', '-ww', '-o', 'pid=,args=', '-p', ','.join(str(pid) for _, pid in wanted.values())], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout
            except OSError:
                pass
            args = {}
            for line in out.splitlines():
                pid, _, rest = line.strip().partition(' ')
                if pid.isdigit():
                    args[pid] = rest
            for jid, (d, pid) in wanted.items():
                if d in args.get(str(pid), ''):
                    alive.add(jid)
    states = {}
    for jid, d in dirs:
        line = result_line(d)
        if line is None and jid in alive:
            line = running_line(d)
        # The worker may have written its result between the two checks above.
        if line is None:
            line = result_line(d)
        states[jid] = line or 'unknown'
    return states

def run_tool(args):
    try:
        done = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    except OSError:
        return ''
    # squeue prints the rows it knows and still exits non-zero when another id in
    # the same call is gone; the printed states are usable.
    return done.stdout

def slurm_states(jobs):
    groups = {}
    for key, jid, cluster in jobs:
        groups.setdefault(cluster, []).append((key, jid))
    states = {}
    for cluster, pairs in groups.items():
        base = ['-M', cluster] if cluster else []
        ids = sorted({jid for _, jid in pairs})
        found = {}
        for line in run_tool(['squeue'] + base + ['-h', '-j', ','.join(ids), '-o', '%i %T']).splitlines():
            jobid, _, state = line.strip().partition(' ')
            base_id = jobid.split('_')[0].split('.')[0]
            if base_id in ids:
                found[base_id] = state.strip()
        missing = [jid for jid in ids if jid not in found]
        if missing:
            for line in run_tool(['sacct'] + base + ['-Xnj', ','.join(missing), '-o', 'JobID,State', '-P']).splitlines():
                jobid, _, state = line.strip().partition('|')
                base_id = jobid.strip().split('_')[0].split('.')[0]
                if base_id in missing and not found.get(base_id):
                    found[base_id] = state.strip()
        for key, jid in pairs:
            states[key] = '%s %s' % (jid, found.get(jid) or 'unknown')
    return states`;

/** Reads the state of the given job ids in one call; `argv` holds only the ids. */
const STATUS_READER = `${JOB_STATE_PY}

process, slurm, states = [], [], {}
for jid in sys.argv[1:]:
    d = os.path.join(root, jid)
    if os.path.exists(d + '/slurm'):
        fields = (read(d + '/slurm') or '').strip().split(';')
        if fields[0].isdigit():
            slurm.append((jid, fields[0], fields[1] if len(fields) > 1 else ''))
        else:
            states[jid] = 'unknown: no slurm job id in %s/slurm' % d
    else:
        # A job directory that does not exist reads as unknown, as the shell status did.
        process.append((jid, d))
states.update(process_states(process))
states.update(slurm_states(slurm))
for jid in sys.argv[1:]:
    print(json.dumps({'id': jid, 'state': states.get(jid, 'unknown')}))`;

/**
 * Lists a host's job directories as JSON lines; `argv[1]` narrows it to one id,
 * and `argv[2]` = `status` adds each job's state to the same call.
 */
const SCAN = `${JOB_STATE_PY}

only = sys.argv[1] if len(sys.argv) > 1 else ''
with_state = len(sys.argv) > 2 and sys.argv[2] == 'status'
try:
    names = sorted(os.listdir(root))
except OSError:
    names = []
rows = []
for name in names:
    if only and name != only:
        continue
    d = os.path.join(root, name)
    # The file a backend wrote at submit identifies it, also for jobs older than meta.json.
    marker = 'slurm' if os.path.exists(d + '/slurm') else 'worker' if os.path.exists(d + '/worker') else None
    if not marker:
        continue
    meta = {}
    try:
        with open(d + '/meta.json') as f:
            meta = json.load(f)
    except (OSError, ValueError):
        pass
    if not isinstance(meta, dict):
        meta = {}
    created = meta.get('created') or time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(os.path.getmtime(d + '/' + marker)))
    rows.append({'id': name, 'name': meta.get('name'), 'backend': 'slurm' if marker == 'slurm' else 'process', 'note': meta.get('note'), 'created': created})
if with_state:
    process, slurm = [], []
    for row in rows:
        d = os.path.join(root, row['id'])
        if row['backend'] == 'slurm':
            fields = (read(d + '/slurm') or '').strip().split(';')
            if fields[0].isdigit():
                slurm.append((row['id'], fields[0], fields[1] if len(fields) > 1 else ''))
            else:
                row['state'] = 'unknown'
        else:
            process.append((row['id'], d))
    states = process_states(process)
    states.update(slurm_states(slurm))
    for row in rows:
        row['state'] = row.get('state') or states.get(row['id'], 'unknown')
for row in rows:
    print(json.dumps(row))`;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Read one record. The name and id must agree, and the fields are validated here,
 * so a damaged file cannot make a job look like another one.
 */
function parseRecord(name: string, raw: string): Job {
  const job = JSON.parse(raw) as Job;
  if (
    job.id + ".json" !== name ||
    !["process", "slurm"].includes(job.backend) ||
    typeof job.name !== "string"
  ) {
    throw new Error("invalid fields");
  }
  checkAlias(job.host);
  return job;
}

/** Remove one local record; a record that is already gone is not an error. */
export function removeRecord(dir: string, id: string): void {
  try {
    unlinkSync(join(dir, `${id}.json`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Write one job record. A file with this id that failed validation is kept next to it
 * and replaced, so re-registering a job whose record was damaged cannot fail with a
 * bare `EEXIST`.
 */
export function saveRecord(dir: string, job: Job): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${job.id}.json`);
  const body = JSON.stringify(job);
  try {
    writeFileSync(path, body, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    renameSync(path, `${path}.invalid-${Date.now()}`);
    writeFileSync(path, body, { mode: 0o600, flag: "wx" });
  }
}

export interface JobStoreOptions {
  dir: string;
  cwds: Map<string, string>;
  /** Clear a remembered cwd that no longer exists; returns the path it held. */
  forgetCwd: (host: string) => string | undefined;
  /** Refresh the footer status after a call may have opened a connection. */
  publish: (ctx: ExtensionContext) => void;
}

export function registerJobs(
  pi: ExtensionAPI,
  control: ControlDir,
  options: JobStoreOptions,
) {
  const { dir, cwds, forgetCwd, publish } = options;
  function records(): { jobs: Job[]; warnings: string[] } {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const jobs: Job[] = [];
    const warnings: string[] = [];
    // Newest first: the job to look at is almost always the one just submitted.
    const names = readdirSync(dir)
      .filter((name) => /^[a-f0-9-]{36}\.json$/.test(name))
      .map((name) => {
        try {
          return { name, mtime: statSync(join(dir, name)).mtimeMs };
        } catch {
          return { name, mtime: 0 };
        }
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const { name } of names) {
      try {
        jobs.push(parseRecord(name, readFileSync(join(dir, name), "utf8")));
      } catch (error) {
        warnings.push(
          `${name}: ignored invalid job record (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    return { jobs, warnings };
  }

  /** The record for one id, read directly instead of scanning every record. */
  function readRecord(id: string): Job | undefined {
    if (!UUID_PATTERN.test(id)) return undefined;
    try {
      return parseRecord(
        `${id}.json`,
        readFileSync(join(dir, `${id}.json`), "utf8"),
      );
    } catch (error) {
      // Missing, damaged or invalid: the caller falls back to the host's own copy.
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== "ENOENT") throw error;
      return undefined;
    }
  }

  function save(job: Job): void {
    saveRecord(dir, job);
  }

  async function run(
    job: Job,
    action: Action | "submit",
    input?: string,
    signal?: AbortSignal,
    options?: JobOptions,
    timeoutSeconds = 30,
  ) {
    const result = await remoteExec(
      control,
      job.host,
      jobCommand(job, action, input, options),
      {
        timeoutSeconds,
        signal,
        cwd: action === "submit" ? cwds.get(job.host) : undefined,
      },
    );
    if (!succeeded(result)) {
      throw new RemoteExecFailure(
        result.stderr.trim() ||
          `Request failed (${result.exitCode}); remote state unknown`,
        result,
      );
    }
    return result.stdout.trim();
  }

  /** The host answered, but the remembered cwd is gone: clear it as `remote` does. */
  function clearMissingCwd(host: string): string {
    const previous = forgetCwd(host);
    return previous
      ? `The remembered working directory ${previous} on ${host} no longer exists and has been cleared.`
      : `The remembered working directory on ${host} no longer exists and has been cleared.`;
  }

  /** One SSH call per batch, so a long job list cannot overflow the command. */
  async function batchStatus(
    host: string,
    jobs: Job[],
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    const states = new Map<string, string>();
    for (const batch of statusBatches(jobs)) {
      const result = await remoteExec(control, host, statusCommand(batch), {
        timeoutSeconds: Math.min(300, 30 + batch.length * 10),
        signal,
      });
      if (!succeeded(result)) {
        throw new Error(
          result.stderr.trim() || `Status request failed (${result.exitCode})`,
        );
      }
      for (const line of result.stdout.split("\n")) {
        let row: Record<string, unknown>;
        try {
          row = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof row.id === "string" && typeof row.state === "string")
          states.set(row.id, row.state);
      }
      // A job whose answer was lost still needs one, and it is not running as far as we know.
      for (const job of batch)
        if (!states.has(job.id)) states.set(job.id, "unknown");
    }
    return states;
  }

  /** Per-host states in parallel; a host that fails reports why, per job. */
  async function queryStates(
    jobs: Job[],
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    const groups = new Map<string, Job[]>();
    for (const job of jobs) {
      const group = groups.get(job.host) ?? [];
      group.push(job);
      groups.set(job.host, group);
    }
    const states = new Map<string, string>();
    await Promise.all(
      [...groups].map(async ([host, hostJobs]) => {
        try {
          for (const [id, state] of await batchStatus(host, hostJobs, signal))
            states.set(id, state);
        } catch (error) {
          for (const job of hostJobs)
            states.set(job.id, `unknown: ${String(error)}`);
        }
      }),
    );
    return states;
  }

  /**
   * Every job the host itself knows about, whichever machine submitted it. Newest first.
   * With `withState`, one call also returns each job's state.
   */
  async function scan(
    host: string,
    signal?: AbortSignal,
    id = "",
    withState = false,
  ): Promise<{ jobs: Job[]; states: Map<string, string> }> {
    const result = await remoteExec(
      control,
      host,
      `python3 -c ${shQuote(SCAN)} ${shQuote(id)}${withState ? " status" : ""}`,
      // One directory listing per job on the host; a slow home directory is the only cost.
      { timeoutSeconds: 60, signal },
    );
    if (!succeeded(result)) {
      throw new Error(
        result.stderr.trim() ||
          `Could not list the jobs on ${host} (${result.exitCode})`,
      );
    }
    const jobs: Job[] = [];
    const states = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const backend = row.backend;
      if (
        typeof row.id !== "string" ||
        !UUID_PATTERN.test(row.id) ||
        (backend !== "slurm" && backend !== "process")
      )
        continue;
      const note = text(row.note);
      const created = text(row.created);
      const state = text(row.state);
      if (state) states.set(row.id, state);
      jobs.push({
        id: row.id,
        host,
        name: text(row.name) ?? "(unnamed)",
        backend,
        ...(note ? { note } : {}),
        ...(created ? { created } : {}),
      });
    }
    return {
      jobs: jobs.sort((a, b) =>
        (b.created ?? "").localeCompare(a.created ?? ""),
      ),
      states,
    };
  }

  /**
   * The registered jobs, or with `host` every job on that host: a job submitted
   * from another machine has no record here until it is addressed by id and host.
   */
  async function list(
    signal?: AbortSignal,
    host?: string,
  ): Promise<{ text: string; details: JobDetails }> {
    const { jobs: registered, warnings } = records();
    let jobs = registered;
    const foreign = new Set<string>();
    const states = new Map<string, string>();
    if (host) {
      const here = new Map(
        registered
          .filter((job) => job.host === host)
          .map((job) => [job.id, job]),
      );
      // One round trip: the host scan returns the state of each job it lists.
      const onHost = await scan(host, signal, "", true);
      for (const [id, state] of onHost.states) states.set(id, state);
      jobs = onHost.jobs.map((job) => ({ ...job, ...here.get(job.id) }));
      for (const job of onHost.jobs) if (!here.has(job.id)) foreign.add(job.id);
      // A record whose remote directory is gone still belongs in the answer.
      const seen = new Set(onHost.jobs.map((job) => job.id));
      for (const job of here.values()) if (!seen.has(job.id)) jobs.push(job);
    }
    // Records the scan did not cover (or every record, without a host).
    const pending = jobs.filter((job) => !states.has(job.id));
    for (const [id, state] of await queryStates(pending, signal))
      states.set(id, state);
    const finished = new Set(
      jobs
        .filter((job) => isTerminalState(states.get(job.id) ?? ""))
        .map((job) => job.id),
    );
    const lines = jobs.map(
      (job) =>
        `${job.id}  ${job.name}  ${job.host}  ${job.backend}  ${states.get(job.id) ?? "unknown"}` +
        (finished.has(job.id) ? "  (finished)" : "") +
        (foreign.has(job.id) ? "  (not registered here)" : "") +
        (job.created ? `  created=${job.created}` : "") +
        (job.note ? `  # ${job.note}` : ""),
    );
    const forgettable = [...finished].filter((id) => !foreign.has(id)).length;
    const hint = [
      ...(forgettable
        ? [
            `[${forgettable} finished jobs. remote_job(action="forget", finished=true) removes their local records.]`,
          ]
        : []),
      ...(foreign.size
        ? [
            `[${foreign.size} jobs on ${host} are not registered on this machine. Pass host together with id to status, logs, wait or cancel to register one.]`,
          ]
        : []),
    ];
    const text =
      [
        ...warnings.map((warning) => `[warning] ${warning}`),
        ...lines,
        ...hint,
      ].join("\n") ||
      (host ? `No jobs found on ${host}.` : "No registered jobs.");
    return {
      text,
      details: {
        action: "list",
        jobs: jobs.map((job) => {
          const state = states.get(job.id) ?? "unknown";
          return {
            id: job.id,
            name: job.name,
            host: job.host,
            backend: job.backend,
            state,
            label: stateWord(state) || "unknown",
            kind: jobState(state),
            foreign: foreign.has(job.id),
            ...(job.created ? { created: job.created } : {}),
            ...(job.note ? { note: job.note } : {}),
          };
        }),
        notes: [...warnings.map((warning) => `[warning] ${warning}`), ...hint],
      },
    };
  }

  /** The job for an id. With `host`, a job unknown here is read from that host and registered. */
  async function find(
    id: string | undefined,
    host: string | undefined,
    signal?: AbortSignal,
  ): Promise<Job> {
    const known = id ? readRecord(id) : undefined;
    if (known) {
      if (host && checkAlias(host) !== known.host)
        throw new Error(
          `Job ${known.id} is registered for host ${known.host}, not ${host}`,
        );
      return known;
    }
    if (!id || !UUID_PATTERN.test(id)) throw new Error("Unknown job ID");
    if (!host)
      throw new Error(
        "Unknown job ID. If the job was submitted from another machine, pass host as well, so its record can be read from that host.",
      );
    const { jobs } = await scan(checkAlias(host), signal, id);
    const [job] = jobs;
    if (!job) throw new Error(`No job ${id} on ${host}`);
    save(job);
    return job;
  }

  /** Remove only records the remote side confirmed are over. */
  async function forgetFinished(
    signal?: AbortSignal,
    host?: string,
  ): Promise<{ text: string; removed: number; host?: string }> {
    const { jobs } = records();
    const candidates = host ? jobs.filter((job) => job.host === host) : jobs;
    if (!candidates.length)
      return {
        text: host ? `No registered jobs for ${host}.` : "No registered jobs.",
        removed: 0,
        ...(host ? { host } : {}),
      };
    const states = await queryStates(candidates, signal);
    const removed = candidates.filter((job) =>
      isTerminalState(states.get(job.id) ?? ""),
    );
    for (const job of removed) removeRecord(dir, job.id);
    if (!removed.length)
      return {
        text: "No job was confirmed finished. No record was removed.",
        removed: 0,
        ...(host ? { host } : {}),
      };
    const kept = candidates.length - removed.length;
    return {
      text: `Removed ${removed.length} finished jobs; ${kept} records kept because the remote state is running or unconfirmed. Remote work was not cancelled.`,
      removed: removed.length,
      ...(host ? { host } : {}),
    };
  }

  /** Register a job and start it; the record exists first, so a lost reply is recoverable. */
  async function submit(
    job: Job,
    input: string,
    signal?: AbortSignal,
    options?: JobOptions,
  ): Promise<{ text: string; remote: string }> {
    save(job);
    try {
      const remote = await run(job, "submit", input, signal, options);
      return {
        text: `Submitted ${job.name}: ${job.id} ${remote}`.trim(),
        remote,
      };
    } catch (error) {
      const result =
        error instanceof RemoteExecFailure ? error.result : undefined;
      // The host never started the process, so a local record would point at nothing.
      if (result?.cwdFailed || result?.connectFailed) {
        removeRecord(dir, job.id);
        if (result.cwdFailed)
          throw new Error(
            `${clearMissingCwd(job.host)} The job was not submitted; retry to run from the home directory.`,
          );
        throw new Error(
          `Could not reach ${job.host}, so the job was not started. Its local record was removed; retry when the host answers. (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      throw new Error(
        `Submission not confirmed. Check ${job.id} before retrying: ${String(error)}`,
      );
    }
  }

  /** The newest lines of a job's log, for the /remote panel. */
  async function logs(
    job: Job,
    lines = 40,
    signal?: AbortSignal,
  ): Promise<string> {
    return run(job, "logs", undefined, signal, { lines }, 120);
  }

  /** Ask the host to cancel a job, for the /remote panel. */
  async function cancel(job: Job, signal?: AbortSignal): Promise<string> {
    return run(job, "cancel", undefined, signal);
  }

  /** Check on the source host that the copy can work; the error names what is missing. */
  async function preflight(
    plan: TransferPlan,
    signal?: AbortSignal,
  ): Promise<string> {
    const result = await remoteExec(
      control,
      plan.host,
      preflightCommand(plan),
      // Two ssh logins plus a size scan that stops itself after 20 s.
      { timeoutSeconds: 90, signal, cwd: cwds.get(plan.host) },
    );
    if (!succeeded(result)) {
      if (result.cwdFailed)
        throw new Error(
          `${clearMissingCwd(plan.host)} Transfer not started; retry to run from the home directory.`,
        );
      throw new Error(
        `Transfer not started. ${result.stderr.trim() || `The check on ${plan.host} failed (${result.timedOut ? "timed out" : result.exitCode})`}`,
      );
    }
    return preflightReport(result.stdout);
  }

  pi.registerTool({
    name: "remote_job",
    label: "Remote job",
    description:
      "Submit and track long-running jobs. Choose slurm explicitly for existing sbatch scripts " +
      "(stdout/stderr routed to private job logs); process for detached shell commands, run with bash -c " +
      "(add `set -o pipefail` when an early stage of a pipeline must fail the job). No automatic fallback. " +
      "Success or failure is the exit code; a pattern can match text from a warning, so do not decide a job failed from logs alone. " +
      "wait blocks until the job ends or the timeout passes. logs returns the newest lines, lines that match a pattern, " +
      "or with offset only what was written since an earlier call. " +
      "transfer copies a file or directory from host straight to another host with rsync, as a job on the source host: " +
      "it resumes when submitted again, and its logs show the progress. " +
      "list shows the jobs registered on this machine; list with host shows every job on that host, also those submitted from another machine. " +
      "Forget removes only the local registration and never cancels remote work; " +
      "forget with finished=true removes only records the remote side confirmed are over.",
    promptSnippet:
      "Submit, wait for, inspect or cancel durable remote tasks by ID",
    promptGuidelines: [
      "Use remote_job with backend process for remote work that can outlast one call (training, validation runs, large copies). Do not start it through remote with setsid, nohup or a trailing &, and do not track it by PID file.",
      "After remote_job submit, use remote_job wait instead of sleep followed by ps; read progress with remote_job logs, passing pattern to filter and the reported offset to get only new lines.",
      "When a remote_job command redirects its own output to a file, pass that path as log at submit so that remote_job logs reads it.",
      "Use remote_job with action transfer to copy data between two remote hosts, and not tar piped through ssh. When the source host has no key for the destination, relay with remote_sync push and pull through this machine instead.",
    ],
    parameters: Type.Object({
      action: StringEnum(
        [
          "submit",
          "transfer",
          "list",
          "status",
          "wait",
          "logs",
          "cancel",
          "forget",
        ] as const,
        {
          description:
            "Operation. forget deletes only the local job record; cancel remote work first if needed.",
        },
      ),
      host: Type.Optional(
        Type.String({
          description:
            "SSH host alias from ~/.ssh/config; required for submit and transfer (the source host). With list: show every job on that host. " +
            "With id: lets status, wait, logs and cancel reach a job that another machine submitted. " +
            "With forget and finished: check and remove only that host's records.",
        }),
      ),
      backend: Type.Optional(
        StringEnum(["slurm", "process"] as const, {
          description: "Required for submit; no automatic fallback.",
        }),
      ),
      name: Type.Optional(
        Type.String({
          description: "Human-readable job name; required for submit.",
        }),
      ),
      to: Type.Optional(
        Type.String({
          description:
            "With transfer: destination host, as an alias from this machine's ~/.ssh/config or user@address. " +
            "Only its address, user and port are used: the source host connects directly with its own key, without ProxyJump.",
        }),
      ),
      source: Type.Optional(
        Type.String({
          description:
            "With transfer: path on the source host. A trailing / copies the directory contents, as in rsync.",
        }),
      ),
      dest: Type.Optional(
        Type.String({
          description:
            "With transfer: path on the destination host. Its parent directory must exist.",
        }),
      ),
      exclude: Type.Optional(
        Type.Array(Type.String(), {
          description: "With transfer: rsync --exclude patterns.",
        }),
      ),
      mode: Type.Optional(
        StringEnum(["overwrite", "new_only", "checksum"] as const, {
          description:
            "With transfer: what an existing destination file means, as in remote_sync. overwrite (default), new_only or checksum.",
        }),
      ),
      input: Type.Optional(
        Type.String({
          description:
            "Remote sbatch script path or detached shell command; required for submit.",
        }),
      ),
      note: Type.Optional(
        Type.String({
          description:
            "With submit: what the job is for and what it leaves behind (for example a directory that must be kept). Shown by list.",
        }),
      ),
      log: Type.Optional(
        Type.String({
          description:
            "With submit: path of the log file the command writes itself, when it redirects its own output. logs then reads this file first.",
        }),
      ),
      id: Type.Optional(
        Type.String({
          description:
            "Job UUID returned by submit; required for status, wait, logs, cancel and forget.",
        }),
      ),
      timeout: Type.Optional(
        Type.Number({
          description: `With wait: seconds to wait before returning while the job still runs (default ${DEFAULT_WAIT_SECONDS}). The job is never stopped by this.`,
        }),
      ),
      lines: Type.Optional(
        Type.Number({
          description: `With logs: number of lines to return (default ${DEFAULT_LOG_LINES}, at most ${MAX_LOG_LINES}).`,
        }),
      ),
      pattern: Type.Optional(
        Type.String({
          description:
            "With logs: return only lines that match this regular expression (Python syntax; `Traceback|ChildFailed` style alternation works).",
        }),
      ),
      offset: Type.Optional(
        Type.Number({
          description:
            'With logs: byte offset from the "next offset" of an earlier logs call. Returns only complete lines written after it, oldest first.',
        }),
      ),
      finished: Type.Optional(
        Type.Boolean({
          description:
            "With forget: remove every record whose remote state is confirmed finished. Running or unreadable records are kept. Cannot be combined with id.",
        }),
      ),
    }),
    outputSchema: JOB_OUTPUT_SCHEMA,
    annotations: { openWorldHint: true, destructiveHint: true },
    ...jobRenderers,
    async execute(_id, params, signal, onUpdate, ctx) {
      // Starts the row's live timer; wait and transfer can run for minutes without output.
      const action = String(params.action);
      onUpdate?.({
        content: [{ type: "text", text: "" }],
        details: { action },
      });
      try {
        let text: string;
        let details: JobDetails = { action };
        if (params.action === "list") {
          const listed = await list(
            signal,
            params.host === undefined ? undefined : checkAlias(params.host),
          );
          text = listed.text;
          details = listed.details;
        } else if (params.action === "submit") {
          if (
            !params.host ||
            !params.backend ||
            !params.input ||
            !params.name
          ) {
            throw new Error("submit requires host, backend, name and input");
          }
          if (params.backend !== "slurm" && params.backend !== "process")
            throw new Error("Invalid backend");
          const job: Job = {
            id: randomUUID(),
            host: checkAlias(params.host),
            backend: params.backend,
            name: params.name,
            ...(params.note ? { note: params.note } : {}),
            created: new Date().toISOString(),
          };
          const submitted = await submit(job, params.input, signal, {
            log: params.log,
          });
          text = submitted.text;
          details = {
            action: "submit",
            id: job.id,
            name: job.name,
            host: job.host,
            backend: job.backend,
            jobInfo: submitted.remote,
          };
        } else if (params.action === "transfer") {
          if (!params.host || !params.to || !params.source || !params.dest)
            throw new Error("transfer requires host, to, source and dest");
          const mode = (params.mode ?? "overwrite") as SyncMode;
          if (!Object.hasOwn(SYNC_MODES, mode)) throw new Error("Invalid mode");
          const host = checkAlias(params.host);
          const to = checkDestination(params.to);
          const plan: TransferPlan = {
            host,
            source: params.source,
            dest: params.dest,
            target: await resolveDestination(to),
            exclude: params.exclude ?? [],
            mode,
          };
          // Nothing is registered or started until the source host can reach the destination.
          const report = await preflight(plan, signal);
          const job: Job = {
            id: randomUUID(),
            host,
            backend: "process",
            name: params.name ?? `transfer to ${to}`,
            ...(params.note ? { note: params.note } : {}),
            created: new Date().toISOString(),
          };
          const submitted = await submit(job, transferCommand(plan), signal);
          text = `${submitted.text}\n${report}\n[Copy runs on ${host}. remote_job wait blocks until it ends; remote_job logs with lines=3 shows the progress.]`;
          details = {
            action: "transfer",
            id: job.id,
            name: job.name,
            host,
            to,
            mode,
            excludes: plan.exclude.length,
            report: report.split("\n"),
          };
        } else if (params.action === "forget" && params.finished) {
          if (params.id)
            throw new Error("forget takes either id or finished, not both");
          const forgotten = await forgetFinished(
            signal,
            params.host === undefined ? undefined : checkAlias(params.host),
          );
          text = forgotten.text;
          details = {
            action: "forget",
            removed: forgotten.removed,
            status: forgotten.text,
            ...(forgotten.host ? { host: forgotten.host } : {}),
          };
        } else if (params.action === "forget") {
          // Local only: a job that is not registered here has nothing to forget.
          const job = params.id ? readRecord(params.id) : undefined;
          if (!job) throw new Error("Unknown job ID");
          removeRecord(dir, job.id);
          text = `Forgot ${job.name}: ${job.id}. Remote work was not cancelled; local metadata only was removed.`;
          details = {
            action: "forget",
            id: job.id,
            name: job.name,
            host: job.host,
            removed: 1,
            status: text,
          };
        } else if (params.action === "wait") {
          const seconds = validateTimeout(
            params.timeout ?? DEFAULT_WAIT_SECONDS,
          );
          const job = await find(params.id, params.host, signal);
          onUpdate?.({
            content: [{ type: "text", text: "" }],
            details: {
              action: "wait",
              id: job.id,
              name: job.name,
              host: job.host,
              backend: job.backend,
            },
          });
          let state = await run(
            job,
            "wait",
            undefined,
            signal,
            { timeout: seconds },
            // The remote loop ends by itself; the margin covers its last poll.
            validateTimeout(Math.ceil(seconds) + 30),
          );
          const hint = isFinishedState(state)
            ? undefined
            : `[Still running after ${seconds}s. Call wait again; logs shows progress.]`;
          if (hint) state += `\n${hint}`;
          text = state;
          details = {
            action: "wait",
            id: job.id,
            name: job.name,
            host: job.host,
            backend: job.backend,
            state: jobState(state),
            ...(hint ? { notes: [hint] } : {}),
          };
        } else if (params.action === "logs") {
          const job = await find(params.id, params.host, signal);
          onUpdate?.({
            content: [{ type: "text", text: "" }],
            details: {
              action: "logs",
              id: job.id,
              name: job.name,
              host: job.host,
              backend: job.backend,
            },
          });
          text = await run(
            job,
            "logs",
            undefined,
            signal,
            {
              lines: params.lines,
              pattern: params.pattern,
              offset: params.offset,
            },
            // A pattern scans the whole file; without one only the tail is read.
            120,
          );
          details = {
            action: "logs",
            id: job.id,
            name: job.name,
            host: job.host,
            backend: job.backend,
          };
        } else if (params.action === "status" || params.action === "cancel") {
          const job = await find(params.id, params.host, signal);
          onUpdate?.({
            content: [{ type: "text", text: "" }],
            details: {
              action: params.action,
              id: job.id,
              name: job.name,
              host: job.host,
              backend: job.backend,
            },
          });
          text = await run(job, params.action, undefined, signal);
          details = {
            action: params.action,
            id: job.id,
            name: job.name,
            host: job.host,
            backend: job.backend,
            ...(params.action === "status"
              ? { state: jobState(text) }
              : { status: text }),
          };
        } else {
          throw new Error("Unsupported job action");
        }
        const structuredContent: Record<string, JsonValue> = {
          action,
          ok: true,
          text,
        };
        if (details.id) structuredContent.id = details.id;
        if (details.host) structuredContent.host = details.host;
        if (details.name) structuredContent.name = details.name;
        if (details.backend) structuredContent.backend = details.backend;
        if (details.to) structuredContent.to = details.to;
        if (action === "list")
          structuredContent.jobs = (details.jobs ?? []).map(structuredRow);
        if (action === "logs") {
          structuredContent.output = text;
          const offset = logOffset(text);
          if (offset !== undefined) structuredContent.next_offset = offset;
        }
        if (action === "status" || action === "wait") {
          structuredContent.state = text.split("\n")[0] ?? "";
          structuredContent.finished = isFinishedState(text);
        }
        if (action === "cancel" && isFinishedState(text)) {
          structuredContent.state = text.split("\n")[0] ?? "";
          structuredContent.finished = true;
        }
        if (details.removed !== undefined)
          structuredContent.removed = details.removed;
        return {
          content: [{ type: "text", text }],
          details,
          structuredContent,
        };
      } finally {
        // A failed call may still have opened a connection the footer should show.
        publish(ctx);
      }
    },
  });
  return { list, logs, cancel, forgetFinished };
}
