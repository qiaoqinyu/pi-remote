import { remotePath, shQuote } from "./script.ts";
import type { JobState } from "./render.ts";

export type Backend = "slurm" | "process";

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

export type JobAction = "status" | "logs" | "cancel" | "wait";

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
export const UUID_PATTERN = /^[a-f0-9-]{36}$/;

export const DEFAULT_LOG_LINES = 100;
export const MAX_LOG_LINES = 2000;
export const DEFAULT_WAIT_SECONDS = 300;

const WORKER = `import os,signal,subprocess,sys,time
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
export function stateWord(state: string): string {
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

/** The main log's next byte offset from the `[...: N bytes; next offset M]` footer. */
export function logOffset(text: string): number | undefined {
  const match = /^\[.+: \d+ bytes; next offset (\d+)/m.exec(text);
  return match ? Number(match[1]) : undefined;
}

/**
 * Poll on the remote side, so one SSH call covers the whole wait.
 * An unreadable state ends the wait too: repeating the query would not improve it.
 */
function waitLoop(backend: Backend, seconds: number): string {
  const step = backend === "process" ? 1 : 10;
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
  sleep $((left < ${step} ? left : ${step}))
done
printf '%s\\n' "$line"`;
}

export function jobCommand(
  job: Job,
  action: JobAction | "submit",
  input = "",
  options: JobOptions = {},
): string {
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
        `nohup python3 -c ${shQuote(WORKER)} "$d" ${shQuote(input)} </dev/null >"$d/output.log" 2>&1 &\nprintf '%s\\n' "$!" >"$d/worker"`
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
        id_set = set(ids)
        found = {}
        for line in run_tool(['squeue'] + base + ['-h', '-j', ','.join(ids), '-o', '%i %T']).splitlines():
            jobid, _, state = line.strip().partition(' ')
            base_id = jobid.split('_')[0].split('.')[0]
            if base_id in id_set:
                found[base_id] = state.strip()
        missing = [jid for jid in ids if jid not in found]
        if missing:
            missing_set = set(missing)
            for line in run_tool(['sacct'] + base + ['-Xnj', ','.join(missing), '-o', 'JobID,State', '-P']).splitlines():
                jobid, _, state = line.strip().partition('|')
                base_id = jobid.strip().split('_')[0].split('.')[0]
                if base_id in missing_set and not found.get(base_id):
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

/** sshd rejects one argv string beyond 128 KiB, so keep batches well below it. */
const STATUS_BATCH_BYTES = 32 * 1024;
const STATUS_PREFIX = `python3 -c ${shQuote(STATUS_READER)}`;

/** One call holds every id in the batch; the state work happens in one Python process. */
export function statusCommand(jobs: Job[]): string {
  return `${STATUS_PREFIX} ${jobs.map((job) => shQuote(job.id)).join(" ")}`;
}

/** Group jobs so one SSH call's script stays inside the command size limit. */
export function statusBatches(jobs: Job[]): Job[][] {
  const batches: Job[][] = [];
  let current: Job[] = [];
  let bytes = STATUS_PREFIX.length;
  for (const job of jobs) {
    const size = job.id.length + 3;
    if (current.length && bytes + size > STATUS_BATCH_BYTES) {
      batches.push(current);
      current = [];
      bytes = STATUS_PREFIX.length;
    }
    current.push(job);
    bytes += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

export function scanCommand(id = "", withState = false): string {
  return `python3 -c ${shQuote(SCAN)} ${shQuote(id)}${withState ? " status" : ""}`;
}
