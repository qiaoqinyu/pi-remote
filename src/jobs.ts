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
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ControlDir, remoteExec, succeeded } from "./ssh.ts";
import { jobRenderers, type JobDetails, type JobState } from "./render.ts";
import { checkAlias, remotePath, shQuote, validateTimeout } from "./script.ts";
import { SYNC_MODES, type SyncMode } from "./rsync.ts";
import {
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
                if newline < 0:
                    break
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
    end = max(data.rfind(b'\n'), data.rfind(b'\r')) + 1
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
      `id=$(sbatch --parsable --output="$d/output.log" --error="$d/error.log" -- ${shQuote(input)})\nprintf '%s\\n' "$id" >"$d/slurm"\nprintf '%s\\n' "$id"`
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

function marker(job: Job): string {
  return `__PI_REMOTE_JOB_${job.id}__`;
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

function statusCommand(jobs: Job[]): string {
  return jobs
    .map(
      (job) =>
        `printf '%s\\n' ${shQuote(marker(job))}\n( ${jobCommand(job, "status")} ) || printf 'unknown: status command exited %s\\n' "$?"`,
    )
    .join("\n");
}

/** Group jobs so one SSH call's script stays inside the command size limit. */
function statusBatches(jobs: Job[]): Job[][] {
  const batches: Job[][] = [];
  let current: Job[] = [];
  let bytes = 0;
  for (const job of jobs) {
    const size = statusCommand([job]).length + 1;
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

function parseStates(stdout: string, jobs: Job[]): Map<string, string> {
  const markers = new Map(jobs.map((job) => [marker(job), job.id]));
  const states = new Map<string, string[]>(jobs.map((job) => [job.id, []]));
  let current: string | undefined;
  for (const line of stdout.split("\n")) {
    const marked = markers.get(line.trim());
    if (marked) current = marked;
    else if (current) states.get(current)?.push(line);
  }
  return new Map(
    jobs.map((job) => [
      job.id,
      states.get(job.id)?.join("\n").trim() || "unknown",
    ]),
  );
}

/** Lists a host's job directories as JSON lines; `argv[1]` narrows it to one id. */
const SCAN = String.raw`import json, os, sys, time
root = os.path.expanduser('~/.local/state/pi-remote/jobs')
only = sys.argv[1] if len(sys.argv) > 1 else ''
try:
    names = sorted(os.listdir(root))
except OSError:
    names = []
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
    print(json.dumps({'id': name, 'name': meta.get('name'), 'backend': 'slurm' if marker == 'slurm' else 'process', 'note': meta.get('note'), 'created': created}))`;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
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

export function registerJobs(
  pi: ExtensionAPI,
  control: ControlDir,
  dir: string,
  cwds: Map<string, string>,
) {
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
        const job = JSON.parse(readFileSync(join(dir, name), "utf8")) as Job;
        if (
          job.id + ".json" !== name ||
          !["process", "slurm"].includes(job.backend) ||
          typeof job.name !== "string"
        ) {
          throw new Error("invalid fields");
        }
        checkAlias(job.host);
        jobs.push(job);
      } catch (error) {
        warnings.push(
          `${name}: ignored invalid job record (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    return { jobs, warnings };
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
      throw new Error(
        result.stderr.trim() ||
          `Request failed (${result.exitCode}); remote state unknown`,
      );
    }
    return result.stdout.trim();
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
      for (const [id, state] of parseStates(result.stdout, batch))
        states.set(id, state);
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

  /** Every job the host itself knows about, whichever machine submitted it. Newest first. */
  async function scan(
    host: string,
    signal?: AbortSignal,
    id = "",
  ): Promise<Job[]> {
    const result = await remoteExec(
      control,
      host,
      `python3 -c ${shQuote(SCAN)} ${shQuote(id)}`,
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
      jobs.push({
        id: row.id,
        host,
        name: text(row.name) ?? "(unnamed)",
        backend,
        ...(note ? { note } : {}),
        ...(created ? { created } : {}),
      });
    }
    return jobs.sort((a, b) =>
      (b.created ?? "").localeCompare(a.created ?? ""),
    );
  }

  /**
   * The registered jobs, or with `host` every job on that host: a job submitted
   * from another machine has no record here until it is addressed by id and host.
   */
  async function list(signal?: AbortSignal, host?: string) {
    const { jobs: registered, warnings } = records();
    let jobs = registered;
    const foreign = new Set<string>();
    if (host) {
      const here = new Map(
        registered
          .filter((job) => job.host === host)
          .map((job) => [job.id, job]),
      );
      const onHost = await scan(host, signal);
      jobs = onHost.map((job) => ({ ...job, ...here.get(job.id) }));
      for (const job of onHost) if (!here.has(job.id)) foreign.add(job.id);
      // A record whose remote directory is gone still belongs in the answer.
      const seen = new Set(onHost.map((job) => job.id));
      for (const job of here.values()) if (!seen.has(job.id)) jobs.push(job);
    }
    const states = await queryStates(jobs, signal);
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
    return (
      [
        ...warnings.map((warning) => `[warning] ${warning}`),
        ...lines,
        ...hint,
      ].join("\n") ||
      (host ? `No jobs found on ${host}.` : "No registered jobs.")
    );
  }

  /** The job for an id. With `host`, a job unknown here is read from that host and registered. */
  async function find(
    id: string | undefined,
    host: string | undefined,
    signal?: AbortSignal,
  ): Promise<Job> {
    const known = records().jobs.find((job) => job.id === id);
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
    const [job] = await scan(checkAlias(host), signal, id);
    if (!job) throw new Error(`No job ${id} on ${host}`);
    save(job);
    return job;
  }

  /** Remove only records the remote side confirmed are over. */
  async function forgetFinished(signal?: AbortSignal): Promise<string> {
    const { jobs } = records();
    if (!jobs.length) return "No registered jobs.";
    const states = await queryStates(jobs, signal);
    const removed = jobs.filter((job) =>
      isTerminalState(states.get(job.id) ?? ""),
    );
    for (const job of removed) unlinkSync(join(dir, `${job.id}.json`));
    if (!removed.length)
      return "No job was confirmed finished. No record was removed.";
    const kept = jobs.length - removed.length;
    return `Removed ${removed.length} finished jobs; ${kept} records kept because the remote state is running or unconfirmed. Remote work was not cancelled.`;
  }

  /** Register a job and start it; the record exists first, so a lost reply is recoverable. */
  async function submit(
    job: Job,
    input: string,
    signal?: AbortSignal,
    options?: JobOptions,
  ): Promise<string> {
    save(job);
    try {
      return `Submitted ${job.name}: ${job.id} ${await run(job, "submit", input, signal, options)}`.trim();
    } catch (error) {
      throw new Error(
        `Submission not confirmed. Check ${job.id} before retrying: ${String(error)}`,
      );
    }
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
            "With id: lets status, wait, logs and cancel reach a job that another machine submitted.",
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
    ...jobRenderers,
    async execute(_id, params, signal, onUpdate) {
      // Starts the row's live timer; wait and transfer can run for minutes without output.
      onUpdate?.({ content: [{ type: "text", text: "" }], details: {} });
      let text: string;
      if (params.action === "list") {
        text = await list(
          signal,
          params.host === undefined ? undefined : checkAlias(params.host),
        );
      } else if (params.action === "submit") {
        if (!params.host || !params.backend || !params.input || !params.name) {
          throw new Error("submit requires host, backend, name and input");
        }
        if (params.backend !== "slurm" && params.backend !== "process")
          throw new Error("Invalid backend");
        text = await submit(
          {
            id: randomUUID(),
            host: checkAlias(params.host),
            backend: params.backend,
            name: params.name,
            ...(params.note ? { note: params.note } : {}),
            created: new Date().toISOString(),
          },
          params.input,
          signal,
          { log: params.log },
        );
      } else if (params.action === "transfer") {
        if (!params.host || !params.to || !params.source || !params.dest)
          throw new Error("transfer requires host, to, source and dest");
        const mode = (params.mode ?? "overwrite") as SyncMode;
        if (!Object.hasOwn(SYNC_MODES, mode)) throw new Error("Invalid mode");
        const host = checkAlias(params.host);
        const to = checkAlias(params.to);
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
        const submitted = await submit(
          {
            id: randomUUID(),
            host,
            backend: "process",
            name: params.name ?? `transfer to ${to}`,
            ...(params.note ? { note: params.note } : {}),
            created: new Date().toISOString(),
          },
          transferCommand(plan),
          signal,
        );
        text = `${submitted}\n${report}\n[Copy runs on ${host}. remote_job wait blocks until it ends; remote_job logs with lines=3 shows the progress.]`;
      } else if (params.action === "forget" && params.finished) {
        if (params.id)
          throw new Error("forget takes either id or finished, not both");
        text = await forgetFinished(signal);
      } else if (params.action === "forget") {
        // Local only: a job that is not registered here has nothing to forget.
        const job = records().jobs.find((job) => job.id === params.id);
        if (!job) throw new Error("Unknown job ID");
        unlinkSync(join(dir, `${job.id}.json`));
        text = `Forgot ${job.name}: ${job.id}. Remote work was not cancelled; local metadata only was removed.`;
      } else if (params.action === "wait") {
        const seconds = validateTimeout(params.timeout ?? DEFAULT_WAIT_SECONDS);
        const job = await find(params.id, params.host, signal);
        text = await run(
          job,
          "wait",
          undefined,
          signal,
          { timeout: seconds },
          // The remote loop ends by itself; the margin covers its last poll.
          validateTimeout(Math.ceil(seconds) + 30),
        );
        if (!isFinishedState(text))
          text += `\n[Still running after ${seconds}s. Call wait again; logs shows progress.]`;
      } else if (params.action === "logs") {
        const job = await find(params.id, params.host, signal);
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
      } else if (params.action === "status" || params.action === "cancel") {
        const job = await find(params.id, params.host, signal);
        text = await run(job, params.action, undefined, signal);
      } else {
        throw new Error("Unsupported job action");
      }
      const details: JobDetails =
        params.action === "status" || params.action === "wait"
          ? { state: jobState(text) }
          : {};
      return { content: [{ type: "text", text }], details };
    },
  });
  return list;
}
