import { spawn } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  getAgentDir,
  truncateTail,
  type AgentToolUpdateCallback,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum, type JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Capture } from "./capture.ts";
import { pruneCache, spillFile } from "./cache.ts";
import { registerJobs, type Job } from "./jobs.ts";
import {
  PanelFrame,
  RemotePanel,
  type ConnectionRow,
  type PanelActions,
  type PanelTab,
} from "./panel.ts";
import {
  remoteRenderers,
  stopRenderTimers,
  syncRenderers,
  type JobRow,
  type RemoteDetails,
  type SyncDetails,
} from "./render.ts";
import {
  findRsync,
  parseRsyncStats,
  rsyncVersion,
  supportsInfoProgress,
  SYNC_MODES,
  type SyncMode,
} from "./rsync.ts";
import {
  checkAlias,
  DEFAULT_TIMEOUT_SECONDS,
  validateTimeout,
} from "./script.ts";
import {
  CONTROL_PERSIST,
  ControlDir,
  remoteExec,
  succeeded,
  type ExecResult,
} from "./ssh.ts";

const CWD_ENTRY = "remote-cwd";
const SYNC_TIMEOUT_SECONDS = 600;
const STATUS_REFRESH_MS = 60_000;
const PREVIEW_INTERVAL_MS = 100;
/** After this, a copy report is longer than the transcript; the card shows a summary instead. */
const SYNC_CHANGE_PREVIEW = 8;

/** Programmatic result of `remote`, matching the shape codemode scripts read. */
const REMOTE_OUTPUT_SCHEMA = Type.Object({
  host: Type.String(),
  stdout: Type.String({
    description: "The command's stdout, bounded to the cached tail",
  }),
  stderr: Type.String({
    description: "The command's stderr, bounded to the cached tail",
  }),
  exit_code: Type.Union([Type.Number(), Type.Null()]),
  cwd: Type.Optional(Type.String()),
  timed_out: Type.Boolean(),
  aborted: Type.Boolean(),
  connect_failed: Type.Boolean(),
  detached: Type.Boolean(),
  duration_ms: Type.Number(),
  cache_files: Type.Optional(
    Type.Array(Type.String(), {
      description: "Full streams, when they were cached locally",
    }),
  ),
  status: Type.String(),
});

/** Programmatic result of `remote_sync`. */
const SYNC_OUTPUT_SCHEMA = Type.Object({
  host: Type.String(),
  direction: Type.String(),
  exit_code: Type.Union([Type.Number(), Type.Null()]),
  ok: Type.Boolean(),
  dry_run: Type.Boolean(),
  files: Type.Optional(
    Type.Number({ description: "Number of regular files transferred" }),
  ),
  sent_bytes: Type.Optional(Type.Number()),
  received_bytes: Type.Optional(Type.Number()),
  changed_files: Type.Optional(
    Type.Array(Type.String(), {
      description: "Dry run: the paths that would change",
    }),
  ),
  status: Type.String(),
  timed_out: Type.Boolean(),
  aborted: Type.Boolean(),
  cache_files: Type.Optional(Type.Array(Type.String())),
});

/** The `remote` fields codemode callers read, instead of parsing the text. */
function remoteStructured(
  host: string,
  result: ExecResult,
  status: string,
): Record<string, JsonValue> {
  return {
    host,
    stdout: result.stdout,
    stderr: result.stderr,
    exit_code: result.exitCode,
    ...(result.cwd ? { cwd: result.cwd } : {}),
    timed_out: result.timedOut,
    aborted: result.aborted,
    connect_failed: result.connectFailed,
    detached: result.detached,
    duration_ms: result.durationMs,
    ...(result.files.length ? { cache_files: result.files } : {}),
    status,
  };
}

/**
 * Show the newest output in the row at most ten times per second. A live progress line
 * changes far faster than a terminal can use, and every update redraws the row.
 */
function previewUpdates<TDetails>(
  onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
  details: () => TDetails,
) {
  let streamed = "";
  let pending: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let last = 0;
  const flush = () => {
    timer = undefined;
    if (pending === undefined) return;
    const text = pending;
    pending = undefined;
    last = Date.now();
    onUpdate?.({ content: [{ type: "text", text }], details: details() });
  };
  return {
    /** The newest output shown so far, for deciding whether a label needs a line break. */
    get text() {
      return streamed;
    },
    push(text: string) {
      streamed = (streamed + text).slice(-8192);
      pending = streamed;
      if (timer) return;
      const wait = PREVIEW_INTERVAL_MS - (Date.now() - last);
      if (wait <= 0) flush();
      else timer = setTimeout(flush, wait);
    },
    /** Show the rest now; the final result carries the full text anyway. */
    flush() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      flush();
    },
  };
}

/**
 * The label that marks a change of stream in the live preview. It starts a new line
 * when the preview does not end one, so it never glues itself to the previous output.
 */
function label(
  last: "stdout" | "stderr" | undefined,
  next: "stdout" | "stderr",
  preview: string,
): string {
  if (last === next) return "";
  return `${preview && !preview.endsWith("\n") ? "\n" : ""}[${next}]\n`;
}

function spill(text: string): string {
  try {
    return spillFile(text);
  } catch (error) {
    return `not cached (${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * rsync rewrites one progress line with carriage returns; the model reads its final
 * state instead of every intermediate percentage.
 */
function collapseProgress(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      return (
        line
          .split("\r")
          .filter((part) => part.trim())
          .at(-1) ?? ""
      );
    })
    .join("\n");
}

/** A dry run's itemized changes: the paths, without the eleven flag characters. */
function changedFiles(text: string): string[] {
  const changes: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^(?:\*deleting\s+|[<>ch.][fdLDS][^ ]*\s+)(.*\S)\s*$/.exec(
      line,
    );
    if (match) changes.push(match[1]!);
  }
  return changes;
}

function formatResult(result: ExecResult): {
  output: string;
  notes: string[];
  status: string;
} {
  let body = result.stdout;
  if (result.stderr.trim())
    body += `${body && !body.endsWith("\n") ? "\n" : ""}[stderr]\n${result.stderr}`;
  const truncation = truncateTail(body, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  const notes: string[] = [];
  if (result.files.length || result.limited) {
    notes.push(
      `[Output truncated. ${result.limited ? "Cache limit reached; output not fully saved." : "Oversized streams cached."} ${result.files.join(", ")}]`,
    );
  } else if (truncation.truncated) {
    notes.push(
      `[Showing last ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full output: ${spill(body)}]`,
    );
  }
  if (result.detached) {
    notes.push(
      `[Command exited while output streams were still open. A background process may still be running; redirect its stdin/stdout/stderr or use remote_job.]`,
    );
  }
  const status = result.timedOut
    ? "timed out"
    : result.aborted
      ? "aborted"
      : result.connectFailed
        ? "ssh failed"
        : `exit ${result.exitCode}`;
  const cancellation =
    result.timedOut || result.aborted
      ? result.stopAcknowledged
        ? "; remote cancellation acknowledged"
        : "; remote state unknown"
      : "";
  return {
    output: truncation.content.replace(/\n$/, ""),
    notes,
    status: `${status}${cancellation}`,
  };
}

interface RsyncRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  /** The output cache limit was reached; rsync itself was not stopped. */
  limited: boolean;
  files: string[];
}

/**
 * Run rsync with spooled output. A long file list must neither block the copy nor kill it at a
 * fixed buffer size, and the newest output should reach the row while the copy still runs.
 */
function runRsync(
  command: string,
  args: string[],
  options: {
    timeoutSeconds: number;
    signal?: AbortSignal;
    onOutput?: (text: string, stream: "stdout" | "stderr") => void;
  },
): Promise<RsyncRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out = new Capture();
    const err = new Capture();
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    let timedOut = false;
    let aborted = false;
    let captureError: unknown;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutSeconds * 1000);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    const capture = (sink: Capture, chunk: Buffer) => {
      if (captureError) return;
      try {
        sink.add(chunk);
      } catch (error) {
        captureError = error;
        stop();
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      capture(out, chunk);
      const text = outDecoder.write(chunk);
      if (text) options.onOutput?.(text, "stdout");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      capture(err, chunk);
      const text = errDecoder.write(chunk);
      if (text) options.onOutput?.(text, "stderr");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error("rsync is not installed on this machine")
          : error,
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      out.close();
      err.close();
      const restOut = outDecoder.end();
      const restErr = errDecoder.end();
      if (restOut) options.onOutput?.(restOut, "stdout");
      if (restErr) options.onOutput?.(restErr, "stderr");
      if (captureError) {
        reject(captureError);
        return;
      }
      resolve({
        code,
        stdout: out.text,
        stderr: err.text,
        timedOut,
        aborted,
        limited: out.limited || err.limited,
        files: [out.file, err.file].filter((path): path is string => !!path),
      });
    });
  });
}

/** Resolve rsync paths without losing rsync's meaningful trailing slash or remote ~ expansion. */
export function resolveSyncPaths(
  host: string,
  localPath: string,
  remotePath: string,
  localCwd: string,
  remoteCwd?: string,
): { local: string; remoteSpec: string } {
  const resolved = isAbsolute(localPath)
    ? localPath
    : resolve(localCwd, localPath);
  const local =
    localPath.endsWith("/") && !resolved.endsWith("/")
      ? `${resolved}/`
      : resolved;
  const homeRelative = remotePath === "~" || remotePath.startsWith("~/");
  const remote =
    homeRelative || isAbsolute(remotePath) || !remoteCwd
      ? remotePath
      : `${remoteCwd.replace(/\/+$/, "")}/${remotePath}`;
  // rsync -s passes paths verbatim, and remote rsync starts in $HOME, so ~/x becomes ./x.
  return {
    local,
    remoteSpec: `${host}:${homeRelative ? `.${remote.slice(1)}` : remote}`,
  };
}

export function registerRemote(
  pi: ExtensionAPI,
  options?: { controlDir?: string },
): void {
  const control = new ControlDir(
    options?.controlDir ?? join(getAgentDir(), "remote"),
  );
  const cwds = new Map<string, string>();
  let statusTimer: NodeJS.Timeout | undefined;
  let refreshing = false;

  const publish = (ctx: ExtensionContext) => {
    const hosts = control.aliases();
    const label = hosts.length ? `remote: ${hosts.join(", ")}` : undefined;
    // The theme is only there in a TUI; the plain label is still correct without it.
    const theme = ctx.ui.theme;
    ctx.ui.setStatus(
      "remote",
      label && theme ? `${theme.fg("success", "●")} ${label}` : label,
    );
  };
  const remember = (host: string, cwd: string | undefined) => {
    if (!cwd || cwds.get(host) === cwd) return;
    cwds.set(host, cwd);
    pi.appendEntry(CWD_ENTRY, { host, cwd });
  };
  /** Forget a directory that no longer exists; returns what it held. */
  const forgetCwd = (host: string): string | undefined => {
    const previous = cwds.get(host);
    if (previous === undefined) return undefined;
    cwds.delete(host);
    pi.appendEntry(CWD_ENTRY, { host, cwd: null });
    return previous;
  };
  const restore = (ctx: ExtensionContext) => {
    cwds.clear();
    // Only the active session branch represents the current remote state.
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== CWD_ENTRY) continue;
      const data = entry.data as
        { host?: string; cwd?: string | null } | undefined;
      if (!data?.host) continue;
      if (data.cwd) cwds.set(data.host, data.cwd);
      else cwds.delete(data.host);
    }
  };

  const jobs = registerJobs(pi, control, {
    dir: join(control.dir, "..", "remote-jobs"),
    cwds,
    forgetCwd,
    publish,
  });

  /** The connection rows the `/remote` panel shows. */
  const connectionRows = async (): Promise<ConnectionRow[]> =>
    Promise.all(
      control.aliases().map(async (host) => {
        const cwd = cwds.get(host);
        try {
          const pid = await control.check(host);
          return {
            host,
            ...(pid !== undefined ? { pid } : {}),
            ...(cwd ? { cwd } : {}),
          };
        } catch (error) {
          return {
            host,
            error: error instanceof Error ? error.message : String(error),
            ...(cwd ? { cwd } : {}),
          };
        }
      }),
    );

  const jobRows = async (): Promise<JobRow[]> =>
    (await jobs.list()).details.jobs ?? [];

  /** A panel row as the job store addresses it. */
  const asJob = (row: JobRow): Job => ({
    id: row.id,
    host: row.host,
    name: row.name,
    backend: row.backend === "slurm" ? "slurm" : "process",
  });

  /** The interactive panel, or nothing when the caller has no terminal. */
  const openPanel = async (ctx: ExtensionContext, tab: PanelTab) => {
    const actions: PanelActions = {
      load: async () => {
        const [connections, jobs] = await Promise.all([
          connectionRows(),
          jobRows(),
        ]);
        return { connections, jobs };
      },
      connections: connectionRows,
      jobs: jobRows,
      disconnect: async (host) => {
        const text = await control.close(host);
        publish(ctx);
        return text;
      },
      disconnectAll: async () => {
        const aliases = control.aliases();
        const outcomes = await Promise.allSettled(
          aliases.map((host) => control.close(host)),
        );
        publish(ctx);
        return outcomes.map(
          (outcome, index) =>
            `${aliases[index]}: ${outcome.status === "fulfilled" ? outcome.value : (outcome.reason as Error).message}`,
        );
      },
      prune: async () => {
        const removed = await control.pruneStale();
        publish(ctx);
        return removed;
      },
      logs: async (row) => jobs.logs(asJob(row), 40),
      cancel: async (row) => {
        const text = await jobs.cancel(asJob(row));
        publish(ctx);
        return text;
      },
      forgetFinished: async () => {
        const result = await jobs.forgetFinished();
        publish(ctx);
        return result.text;
      },
    };
    await ctx.ui.custom<string | undefined>(
      (tui, theme, keybindings, done) =>
        new PanelFrame(
          new RemotePanel(
            theme,
            keybindings,
            () => tui.requestRender(),
            done,
            actions,
            { connections: [], jobs: [] },
            { tab, load: true },
          ),
          theme,
        ),
      {
        overlay: true,
        overlayOptions: { width: "92%", maxHeight: "80%", margin: 1 },
        blocked: { kind: "question", message: "Remote panel" },
      },
    );
  };

  pi.on("session_start", async (_event, ctx) => {
    pruneCache();
    restore(ctx);
    publish(ctx);
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = setInterval(() => {
      // Drop sockets whose master died, off the render path, then refresh the footer.
      if (refreshing) return;
      refreshing = true;
      control
        .pruneStale()
        .catch(() => [])
        .then(() => {
          refreshing = false;
          publish(ctx);
        });
    }, STATUS_REFRESH_MS);
    statusTimer.unref();
  });
  pi.on("session_tree", async (_event, ctx) => {
    restore(ctx);
    publish(ctx);
  });
  pi.on("session_shutdown", async () => {
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = undefined;
    stopRenderTimers();
  });

  pi.registerTool({
    name: "remote",
    label: "Remote",
    description:
      "Run a shell command on an SSH host from ~/.ssh/config over a persistent connection. " +
      "The working directory is remembered per host between calls. " +
      `Returns stdout, then stderr, then exit code and final cwd. Output is truncated to the last ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}; oversized output is cached subject to quota.`,
    promptSnippet:
      "Run a shell command on a remote SSH host with per-host persistent working directory",
    promptGuidelines: [
      "Use remote instead of running ssh through bash for any command on a host from ~/.ssh/config. Put the whole multi-line script in one remote call; no quoting for ssh is needed.",
      "Use remote_sync instead of scp or rsync through bash to copy files to or from a remote host.",
    ],
    parameters: Type.Object({
      host: Type.String({ description: "SSH host alias from ~/.ssh/config" }),
      command: Type.String({
        description:
          "Shell script to run with bash on the remote host. Written as-is; do not wrap it in ssh or extra quoting.",
      }),
      cwd: Type.Optional(
        Type.String({
          description:
            "Directory to run in. Defaults to the directory the previous call on this host ended in. `~` is expanded on the remote.",
        }),
      ),
      timeout: Type.Optional(
        Type.Number({
          description: `Seconds before the remote process group is killed (default ${DEFAULT_TIMEOUT_SECONDS}).`,
        }),
      ),
    }),
    outputSchema: REMOTE_OUTPUT_SCHEMA,
    annotations: { openWorldHint: true, destructiveHint: true },
    ...remoteRenderers,
    async execute(_id, params, signal, onUpdate, ctx) {
      const host = checkAlias(params.host);
      // Starts the row's live timer before the first output arrives.
      const rememberedCwd =
        params.cwd === undefined ? cwds.get(host) : undefined;
      // The cwd is known before the first marker: show where the call runs at once.
      const effectiveCwd = params.cwd ?? rememberedCwd;
      const progress = previewUpdates<RemoteDetails>(onUpdate, () => ({
        host,
        cwd: effectiveCwd,
      }));
      onUpdate?.({
        content: [{ type: "text", text: "" }],
        details: { host, cwd: effectiveCwd },
      });
      let lastStream: "stdout" | "stderr" | undefined;
      const result = await remoteExec(control, host, params.command, {
        cwd: effectiveCwd,
        timeoutSeconds: params.timeout ?? DEFAULT_TIMEOUT_SECONDS,
        signal,
        onOutput: (chunk, stream) => {
          // A plain stdout call has no labels; a switch marks which side is speaking,
          // so stderr text does not stay styled after stdout resumes.
          if (stream === "stderr" && lastStream !== "stderr")
            progress.push(label(lastStream, "stderr", progress.text));
          else if (stream === "stdout" && lastStream === "stderr")
            progress.push(label(lastStream, "stdout", progress.text));
          lastStream = stream;
          progress.push(chunk);
        },
      });
      progress.flush();
      let clearedCwd = false;
      if (rememberedCwd && result.cwdFailed) {
        cwds.delete(host);
        pi.appendEntry(CWD_ENTRY, { host, cwd: null });
        clearedCwd = true;
      } else {
        remember(host, result.cwd);
      }
      publish(ctx);
      const { output, notes, status } = formatResult(result);
      if (clearedCwd)
        notes.push(
          `[Remembered cwd was unavailable and has been cleared: ${rememberedCwd}]`,
        );
      const where = result.cwd ? ` · cwd ${result.cwd}` : "";
      const text = [
        ...(output ? [output] : []),
        ...notes,
        `[${host}: ${status} · ${(result.durationMs / 1000).toFixed(1)}s${where}]`,
      ].join("\n");
      const details: RemoteDetails = {
        host,
        exitCode: result.exitCode,
        cwd: result.cwd,
        detached: result.detached,
        status,
        notes,
      };
      return {
        content: [{ type: "text", text }],
        details,
        structuredContent: remoteStructured(host, result, status),
        ...(succeeded(result) ? {} : { isError: true }),
      };
    },
  });

  pi.registerTool({
    name: "remote_sync",
    label: "Remote sync",
    description:
      "Copy files between this machine and an SSH host with rsync over the same persistent connection. " +
      "Never deletes files on the destination. A relative remote path is resolved against the host's remembered working directory. " +
      "By default a destination file is replaced when its size or modification time differs. " +
      'Copying between two remote hosts is remote_job(action="transfer"), not remote_sync.',
    promptSnippet:
      "Copy files to or from an SSH host with rsync over the same persistent connection",
    parameters: Type.Object({
      host: Type.String({ description: "SSH host alias from ~/.ssh/config" }),
      direction: StringEnum(["push", "pull"] as const, {
        description: "push: local to remote. pull: remote to local.",
      }),
      local: Type.String({
        description:
          "Local path, relative to the Pi working directory. A trailing / copies directory contents, as in rsync.",
      }),
      remote: Type.String({
        description: "Remote path. `~` is expanded on the remote.",
      }),
      exclude: Type.Optional(
        Type.Array(Type.String(), { description: "rsync --exclude patterns" }),
      ),
      mode: Type.Optional(
        StringEnum(["overwrite", "new_only", "checksum"] as const, {
          description:
            "overwrite (default): replace files whose size or mtime differs. " +
            "new_only: copy only files missing on the destination and leave existing ones untouched. " +
            "checksum: compare file contents instead of size and mtime; slower, verifies every file.",
        }),
      ),
      dry_run: Type.Optional(
        Type.Boolean({
          description:
            "List what would be copied, one itemized line per file, without copying anything.",
        }),
      ),
      timeout: Type.Optional(
        Type.Number({
          description: `Seconds before rsync is stopped (default ${SYNC_TIMEOUT_SECONDS}). Partial transfers can be resumed by retrying.`,
        }),
      ),
    }),
    outputSchema: SYNC_OUTPUT_SCHEMA,
    annotations: { openWorldHint: true, destructiveHint: true },
    ...syncRenderers,
    async execute(_id, params, signal, onUpdate, ctx) {
      const host = checkAlias(params.host);
      const timeout = validateTimeout(params.timeout ?? SYNC_TIMEOUT_SECONDS);
      const mode = (params.mode ?? "overwrite") as SyncMode;
      if (!Object.hasOwn(SYNC_MODES, mode)) throw new Error("Invalid mode");
      const dryRun = params.dry_run === true;
      const excludes = params.exclude ?? [];
      const direction: "push" | "pull" =
        params.direction === "pull" ? "pull" : "push";
      const progress = previewUpdates<SyncDetails>(onUpdate, () => ({
        host,
        direction,
        excludes,
        dryRun,
      }));
      onUpdate?.({
        content: [{ type: "text", text: "" }],
        details: { host, direction, excludes, dryRun },
      });
      const rsync = await findRsync();
      // Progress output exists from rsync 3.1; older ones still copy, their stats arrive at the end.
      const verbose =
        !dryRun && supportsInfoProgress(await rsyncVersion(rsync));
      control.ensure();
      const { local, remoteSpec } = resolveSyncPaths(
        host,
        params.local,
        params.remote,
        ctx.cwd,
        cwds.get(host),
      );
      const args = [
        "-az",
        ...SYNC_MODES[mode],
        ...(dryRun ? ["-n", "--itemize-changes"] : []),
        "--stats",
        ...(verbose ? ["--info=progress2"] : []),
        // rsync 3.0+: without it the remote shell would word-split every path.
        "-s",
        "-e",
        ["ssh", ...control.sshOptions(host)].join(" "),
        ...excludes.flatMap((pattern) => ["--exclude", pattern]),
        "--",
        ...(params.direction === "push"
          ? [local, remoteSpec]
          : [remoteSpec, local]),
      ];
      const started = Date.now();
      let lastStream: "stdout" | "stderr" | undefined;
      const run = await runRsync(rsync, args, {
        timeoutSeconds: timeout,
        signal,
        onOutput: (chunk, stream) => {
          if (stream === "stderr" && lastStream !== "stderr")
            progress.push(label(lastStream, "stderr", progress.text));
          else if (stream === "stdout" && lastStream === "stderr")
            progress.push(label(lastStream, "stdout", progress.text));
          lastStream = stream;
          progress.push(chunk);
        },
      });
      progress.flush();
      publish(ctx);
      // rsync rewrites one progress line with carriage returns; the model reads its latest state.
      const output = collapseProgress(`${run.stdout}${run.stderr}`.trim());
      const preview = truncateTail(output);
      // Capture already spooled the full output; spilling again would be a second
      // copy and a second "Full output" line.
      const saved = run.files.length > 0;
      const syncText =
        preview.truncated && !saved
          ? `${preview.content}\n[Full output: ${spill(output)}]`
          : output;
      // rsync 24 means some source files vanished mid-run; the rest was copied. That is
      // normal for live directories (logs, caches), so it is not a failure of the copy.
      const vanished = run.code === 24;
      const status =
        run.code === 0
          ? dryRun
            ? "dry run; nothing was copied"
            : "ok"
          : vanished
            ? dryRun
              ? "dry run; some source files disappeared while it ran"
              : "exit 24: some source files disappeared while the copy ran; the rest was copied"
            : dryRun
              ? run.aborted
                ? "dry run stopped; nothing was copied"
                : run.timedOut
                  ? `dry run timed out after ${timeout}s; nothing was copied`
                  : `exit ${run.code ?? "unknown"}`
              : run.aborted
                ? "aborted; partial files kept, retry to resume"
                : run.timedOut
                  ? `timed out after ${timeout}s; partial files kept, retry to resume`
                  : `exit ${run.code ?? "unknown"}`;
      const changes = dryRun ? changedFiles(output) : [];
      const details: SyncDetails = {
        host,
        exitCode: run.code,
        timedOut: run.timedOut,
        aborted: run.aborted,
        limited: run.limited,
        status,
        direction,
        excludes,
        dryRun,
        stats: {
          ...parseRsyncStats(output),
          durationMs: Date.now() - started,
        },
        ...(changes.length
          ? {
              changes: changes.slice(0, SYNC_CHANGE_PREVIEW),
              changed: changes.length,
            }
          : {}),
      };
      const notes = [
        ...(run.files.length
          ? [`[Output truncated. Full output: ${run.files.join(", ")}]`]
          : []),
        ...(run.limited
          ? [
              "[Output cache limit reached. The copy itself was not stopped; narrow it with exclude if you need the full list.]",
            ]
          : []),
      ];
      return {
        content: [
          {
            type: "text",
            text: [
              [syncText, ...notes].filter(Boolean).join("\n"),
              `[rsync ${params.direction} ${host}: ${status}]`,
            ]
              .join("\n")
              .trim(),
          },
        ],
        details,
        structuredContent: {
          host,
          direction,
          exit_code: run.code,
          ok: run.code === 0 || vanished,
          dry_run: dryRun,
          ...(details.stats?.files !== undefined
            ? { files: details.stats.files }
            : {}),
          ...(details.stats?.sent !== undefined
            ? { sent_bytes: details.stats.sent }
            : {}),
          ...(details.stats?.received !== undefined
            ? { received_bytes: details.stats.received }
            : {}),
          ...(changes.length ? { changed_files: changes } : {}),
          ...(details.changed !== undefined
            ? { changed_count: details.changed }
            : {}),
          status,
          timed_out: run.timedOut,
          aborted: run.aborted,
          ...(run.files.length ? { cache_files: run.files } : {}),
        },
        ...(run.code === 0 || vanished ? {} : { isError: true }),
      };
    },
  });

  pi.registerCommand("remote", {
    description:
      "List connections or jobs, refresh, or disconnect SSH connections that Pi opened for the remote tools",
    getArgumentCompletions: (prefix) => {
      const parts = /^(\S*)(?:\s+(.*))?$/.exec(prefix);
      const verb = parts?.[1] ?? "";
      // A space after the verb is what starts the target, even an extra one.
      if (!/^\S+\s/.test(prefix)) {
        const verbs = [
          "list",
          "jobs",
          "refresh",
          "close",
          "close all",
          "disconnect",
          "disconnect all",
        ].filter((value) => value.startsWith(prefix));
        return verbs.length
          ? verbs.map((value) => ({ value, label: value }))
          : null;
      }
      if (verb !== "close" && verb !== "disconnect") return null;
      const arg = (parts?.[2] ?? "").trim();
      const targets = [...new Set(["all", ...control.aliases()])];
      const matches = targets.filter((target) => target.startsWith(arg));
      return matches.length
        ? matches.map((target) => ({
            value: `${verb} ${target}`,
            label: target,
          }))
        : null;
    },
    handler: async (args, ctx) => {
      const [verb = "list", target] = args.trim().split(/\s+/).filter(Boolean);
      try {
        if (verb === "jobs") {
          if (ctx.mode === "tui") {
            await openPanel(ctx, "jobs");
            return;
          }
          ctx.ui.notify((await jobs.list()).text, "info");
          return;
        }
        if (verb === "refresh") {
          const removed = await control.pruneStale();
          publish(ctx);
          ctx.ui.notify(
            removed.length
              ? `Removed stale sockets: ${removed.join(", ")}`
              : "No stale sockets. Live connections left unchanged.",
            "info",
          );
          return;
        }
        if (verb === "close" || verb === "disconnect") {
          const targets =
            target === "all"
              ? control.aliases()
              : target
                ? [checkAlias(target)]
                : [];
          if (!targets.length) {
            ctx.ui.notify(
              target
                ? "Nothing to disconnect."
                : `Usage: /remote ${verb} <host|all>`,
              "info",
            );
            return;
          }
          const outcomes = await Promise.allSettled(
            targets.map((alias) => control.close(alias)),
          );
          const lines = outcomes.map(
            (outcome, index) =>
              `${targets[index]}: ${outcome.status === "fulfilled" ? outcome.value : (outcome.reason as Error).message}`,
          );
          publish(ctx);
          ctx.ui.notify(
            lines.join("\n"),
            outcomes.some((outcome) => outcome.status === "rejected")
              ? "warning"
              : "info",
          );
          return;
        }
        if (verb !== "list")
          throw new Error(
            "Usage: /remote [list] | /remote refresh | /remote jobs | /remote disconnect <host|all>",
          );
        if (ctx.mode === "tui") {
          await openPanel(ctx, "connections");
          return;
        }
        const aliases = control.aliases();
        if (!aliases.length) {
          publish(ctx);
          ctx.ui.notify(
            `No connections opened by Pi.\nControl directory: ${control.dir}`,
            "info",
          );
          return;
        }
        const rows = await Promise.all(
          aliases.map(async (alias) => {
            let state: string;
            try {
              const pid = await control.check(alias);
              state = pid ? `● master pid ${pid}` : "○ stale socket";
            } catch (error) {
              state = `unknown: ${error instanceof Error ? error.message : String(error)}`;
            }
            const cwd = cwds.get(alias);
            return `${alias}  ${state}${cwd ? `  cwd ${cwd}` : ""}`;
          }),
        );
        publish(ctx);
        ctx.ui.notify(
          `${rows.join("\n")}\nIdle masters exit after ${CONTROL_PERSIST}. Use /remote disconnect <host|all> after renaming a host or to close it now. Control directory: ${control.dir}`,
          "info",
        );
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      }
    },
  });
}
