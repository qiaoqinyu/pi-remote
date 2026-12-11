import { join } from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  getAgentDir,
  truncateTail,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { pruneCache, spill } from "./cache.ts";
import { registerJobs, type Job } from "./jobs.ts";
import {
  PanelFrame,
  RemotePanel,
  type ConnectionRow,
  type PanelActions,
  type PanelTab,
} from "./panel.ts";
import {
  previewUpdates,
  remoteRenderers,
  stopRenderTimers,
  type JobRow,
  type RemoteDetails,
} from "./render.ts";
import { checkAlias, DEFAULT_TIMEOUT_SECONDS } from "./script.ts";
import {
  CONTROL_PERSIST,
  ControlDir,
  remoteExec,
  succeeded,
  type ExecResult,
} from "./ssh.ts";
import { registerSync } from "./sync.ts";

const CWD_ENTRY = "remote-cwd";
const STATUS_REFRESH_MS = 60_000;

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

  registerSync(pi, control, { cwds, publish });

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

  const jobRows = async (signal?: AbortSignal): Promise<JobRow[]> =>
    (await jobs.list(signal)).details.jobs ?? [];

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
      load: async (signal) => {
        const [connections, jobs] = await Promise.all([
          connectionRows(),
          jobRows(signal),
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
      logs: async (row, signal) => jobs.logs(asJob(row), 40, signal),
      cancel: async (row, signal) => {
        const text = await jobs.cancel(asJob(row), signal);
        publish(ctx);
        return text;
      },
      forgetFinished: async (signal) => {
        const result = await jobs.forgetFinished(signal);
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
      const result = await remoteExec(control, host, params.command, {
        cwd: effectiveCwd,
        timeoutSeconds: params.timeout ?? DEFAULT_TIMEOUT_SECONDS,
        signal,
        onOutput: (chunk, stream) => progress.pushStream(chunk, stream),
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
        const rows = await connectionRows();
        if (!rows.length) {
          publish(ctx);
          ctx.ui.notify(
            `No connections opened by Pi.\nControl directory: ${control.dir}`,
            "info",
          );
          return;
        }
        const lines = rows.map((row) => {
          const state = row.error
            ? `unknown: ${row.error}`
            : row.pid !== undefined
              ? `● master pid ${row.pid}`
              : "○ stale socket";
          return `${row.host}  ${state}${row.cwd ? `  cwd ${row.cwd}` : ""}`;
        });
        publish(ctx);
        ctx.ui.notify(
          `${lines.join("\n")}\nIdle masters exit after ${CONTROL_PERSIST}. Use /remote disconnect <host|all> after renaming a host or to close it now. Control directory: ${control.dir}`,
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
