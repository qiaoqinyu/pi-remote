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
import {
  DEFAULT_LOG_LINES,
  DEFAULT_WAIT_SECONDS,
  isFinishedState,
  isTerminalState,
  jobCommand,
  jobState,
  logOffset,
  MAX_LOG_LINES,
  scanCommand,
  stateWord,
  statusBatches,
  statusCommand,
  UUID_PATTERN,
  type Job,
  type JobAction,
  type JobOptions,
} from "./job-scripts.ts";
import { jobRenderers, type JobDetails } from "./render.ts";
import { SYNC_MODES, type SyncMode } from "./rsync.ts";
import { checkAlias, validateTimeout } from "./script.ts";
import { ControlDir, remoteExec, succeeded, type ExecResult } from "./ssh.ts";
import {
  checkDestination,
  preflightCommand,
  preflightReport,
  resolveDestination,
  transferCommand,
  type TransferPlan,
} from "./transfer.ts";

export type { Job, JobOptions } from "./job-scripts.ts";

/** A failed remote call, kept together with what it says about the host and the cwd. */
class RemoteExecFailure extends Error {
  readonly result: ExecResult;

  constructor(message: string, result: ExecResult) {
    super(message);
    this.result = result;
  }
}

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
    !job ||
    typeof job !== "object" ||
    job.id + ".json" !== name ||
    !["process", "slurm"].includes(job.backend) ||
    typeof job.name !== "string"
  ) {
    throw new Error("invalid fields");
  }
  checkAlias(job.host);
  return job;
}

function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Remove one local record; a record that is already gone is not an error. */
export function removeRecord(dir: string, id: string): void {
  removeFile(join(dir, `${id}.json`));
}

/**
 * Write one job record atomically. An existing file that fails validation is kept
 * beside the new record, while a concurrent write of a valid record converges
 * cleanly without creating an `.invalid-*` copy.
 */
export function saveRecord(dir: string, job: Job): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${job.id}.json`;
  const path = join(dir, name);
  try {
    parseRecord(name, readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      try {
        renameSync(path, `${path}.invalid-${Date.now()}`);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code !== "ENOENT")
          throw renameError;
      }
    }
  }
  const tmp = join(dir, `.${job.id}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(job), { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch (error) {
    removeFile(tmp);
    throw error;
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
    action: JobAction | "submit",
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
      scanCommand(id, withState),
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
      const notifyJob = (job: Job) =>
        onUpdate?.({
          content: [{ type: "text", text: "" }],
          details: {
            action,
            id: job.id,
            name: job.name,
            host: job.host,
            backend: job.backend,
          },
        });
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
            backend: job.backend,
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
          notifyJob(job);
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
          notifyJob(job);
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
          notifyJob(job);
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
