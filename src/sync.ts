import { spawn } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  truncateTail,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { spill } from "./cache.ts";
import { Capture } from "./capture.ts";
import { previewUpdates, syncRenderers, type SyncDetails } from "./render.ts";
import {
  findRsync,
  parseRsyncStats,
  rsyncVersion,
  supportsInfoProgress,
  SYNC_MODES,
  type SyncMode,
} from "./rsync.ts";
import { checkAlias, validateTimeout } from "./script.ts";
import { ControlDir } from "./ssh.ts";

const SYNC_TIMEOUT_SECONDS = 600;
/** After this, a copy report is longer than the transcript; the card shows a summary instead. */
const SYNC_CHANGE_PREVIEW = 8;

/** Programmatic result of `remote_sync`. */
export const SYNC_OUTPUT_SCHEMA = Type.Object({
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

function formatSyncStatus(
  run: Pick<RsyncRun, "code" | "timedOut" | "aborted">,
  dryRun: boolean,
  timeout: number,
): string {
  if (run.code === 0) return dryRun ? "dry run; nothing was copied" : "ok";
  // rsync 24 means some source files vanished mid-run; the rest was copied. That is
  // normal for live directories (logs, caches), so it is not a failure of the copy.
  if (run.code === 24)
    return dryRun
      ? "dry run; some source files disappeared while it ran"
      : "exit 24: some source files disappeared while the copy ran; the rest was copied";
  if (run.aborted)
    return dryRun
      ? "dry run stopped; nothing was copied"
      : "aborted; partial files kept, retry to resume";
  if (run.timedOut)
    return dryRun
      ? `dry run timed out after ${timeout}s; nothing was copied`
      : `timed out after ${timeout}s; partial files kept, retry to resume`;
  return `exit ${run.code ?? "unknown"}`;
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
  if (options.signal?.aborted) {
    return Promise.resolve({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      limited: false,
      files: [],
    });
  }
  return new Promise((resolveRun, reject) => {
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
      if (killTimer) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
      }, 2000);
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
      out.close();
      err.close();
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
      resolveRun({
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

export interface SyncToolOptions {
  cwds: Map<string, string>;
  publish: (ctx: ExtensionContext) => void;
}

export function registerSync(
  pi: ExtensionAPI,
  control: ControlDir,
  { cwds, publish }: SyncToolOptions,
): void {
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
    promptGuidelines: [
      "Use remote_sync instead of scp or rsync through bash to copy files to or from a remote host.",
    ],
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
      const run = await runRsync(rsync, args, {
        timeoutSeconds: timeout,
        signal,
        onOutput: (chunk, stream) => progress.pushStream(chunk, stream),
      });
      progress.flush();
      publish(ctx);
      // rsync rewrites one progress line with carriage returns; the model reads its latest state.
      const output = collapseProgress(`${run.stdout}${run.stderr}`.trim());
      const preview = truncateTail(output);
      // Capture already spooled the full output; spilling again would be a second
      // copy and a second "Full output" line, while preview.content still bounds lines and bytes.
      const saved = run.files.length > 0;
      const syncText =
        preview.truncated && !saved
          ? `${preview.content}\n[Full output: ${spill(output)}]`
          : preview.content;
      const vanished = run.code === 24;
      const status = formatSyncStatus(run, dryRun, timeout);
      const changes = dryRun ? changedFiles(output) : [];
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
        ...(notes.length ? { notes } : {}),
        ...(changes.length
          ? {
              changes: changes.slice(0, SYNC_CHANGE_PREVIEW),
              changed: changes.length,
            }
          : {}),
      };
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
          status,
          timed_out: run.timedOut,
          aborted: run.aborted,
          ...(run.files.length ? { cache_files: run.files } : {}),
        },
        ...(run.code === 0 || vanished ? {} : { isError: true }),
      };
    },
  });
}
