/**
 * TUI presentation of the remote tools, in the style of the built-in bash and codemode rows: the
 * call shows the host and the highlighted command, the result shows a collapsed preview of the
 * output, one status line, and the time the call has run or took.
 *
 * The model reads `content` only. Renderers read `details` for the status and use the arguments
 * from `context.args`, so the transcript text stays unchanged.
 */
import {
  highlightCode,
  truncateToVisualLines,
  type AgentToolResult,
  type Theme,
  type ToolDefinition,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Spacer,
  Text,
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";

type Context = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
type Result = AgentToolResult<unknown>;
type Color = Parameters<Theme["fg"]>[0];

/** Arguments may still be streaming, so every field can be missing. */
interface Renderers<Args> {
  renderCall(args: Partial<Args>, theme: Theme, context: Context): Component;
  renderResult(
    result: Result,
    options: ToolRenderResultOptions,
    theme: Theme,
    context: Context,
  ): Component;
}

interface RemoteArgs {
  host: string;
  command: string;
  cwd: string;
  timeout: number;
}

interface SyncArgs {
  host: string;
  /** StringEnum fields have no static type. */
  direction: unknown;
  local: string;
  remote: string;
  exclude: string[];
  mode: unknown;
  dry_run: boolean;
}

interface JobArgs {
  action: unknown;
  host: string;
  id: string;
  backend: unknown;
  name: string;
  input: string;
  to: string;
  source: string;
  dest: string;
  timeout: number;
  lines: number;
  offset: number;
  pattern: string;
  finished: boolean;
}

const COMMAND_PREVIEW_LINES = 6;
const OUTPUT_PREVIEW_LINES = 8;

export interface RemoteDetails {
  host: string;
  exitCode: number | null;
  cwd?: string;
  detached: boolean;
  /** `exit 0`, `timed out; remote state unknown`, ... */
  status: string;
  /** Bracketed notes between the output and the final status line of `content`. */
  notes: string[];
}

export interface SyncDetails {
  host: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  overLimit: boolean;
  status: string;
}

/** What a status line means; set for `status` and `wait`, whose text is one status line. */
export type JobState = "completed" | "failed" | "active" | "unknown";
export interface JobDetails {
  state?: JobState;
}

interface RowState {
  startedAt?: number;
  ticker?: NodeJS.Timeout;
}

/** `4.2s` below a minute, then `1m 30s` and `2h 3m 4s`, as the built-in rows. */
function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${total % 60}s`;
}

/** Start the row's clock when execution starts; called from `renderCall`. */
function startTimer(context: Context): void {
  const state = context.state as RowState;
  if (context.executionStarted) state.startedAt ??= Date.now();
}

/** `Elapsed`, redrawn every second while the call runs, then `Took` from the recorded duration. */
function timerText(context: Context, isPartial: boolean): string | undefined {
  const state = context.state as RowState;
  if (isPartial && !context.isError) {
    if (!state.ticker) {
      state.ticker = setInterval(() => context.invalidate(), 1000);
      state.ticker.unref();
    }
    return state.startedAt === undefined
      ? undefined
      : `Elapsed ${formatDuration(Date.now() - state.startedAt)}`;
  }
  clearInterval(state.ticker);
  state.ticker = undefined;
  return context.durationMs === undefined
    ? undefined
    : `Took ${formatDuration(context.durationMs)}`;
}

/**
 * Remote output can carry colors, cursor movement and carriage-return progress bars. Keep the
 * latest state of a rewritten line and drop the escape sequences, so the theme colors hold.
 */
function cleanLine(line: string): string {
  const latest = line.replace(/\r+$/, "").split("\r").at(-1) ?? "";
  return replaceControlCharacters(
    stripTerminalSequences(latest).replace(/\t/g, "   "),
  );
}

function textOf(result: Result): string {
  return result.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

function title(theme: Theme, name: string): string {
  return theme.fg("toolTitle", theme.bold(name));
}

/** Collapsed text limited to visual lines, so one long wrapped line cannot fill the screen. */
class Preview implements Component {
  private width?: number;
  private lines: string[] = [];
  private readonly text: string;
  private readonly maxLines: number;
  private readonly keep: "start" | "end";
  private readonly hint: (hidden: number) => string;

  constructor(
    text: string,
    maxLines: number,
    keep: "start" | "end",
    hint: (hidden: number) => string,
  ) {
    this.text = text;
    this.maxLines = maxLines;
    this.keep = keep;
    this.hint = hint;
  }

  render(width: number): string[] {
    if (width !== this.width) {
      const { visualLines, skippedCount } = truncateToVisualLines(
        this.text,
        this.maxLines,
        width,
        0,
        this.keep,
      );
      const hint = skippedCount
        ? [truncateToWidth(this.hint(skippedCount), width, "...")]
        : [];
      this.lines =
        this.keep === "start"
          ? [...visualLines, ...hint]
          : [...hint, ...visualLines];
      this.width = width;
    }
    return this.lines;
  }

  invalidate(): void {
    this.width = undefined;
  }
}

/** The whole text when the row is expanded, otherwise the first or last lines with a hint. */
function block(
  text: string,
  theme: Theme,
  context: Context,
  keep: "start" | "end",
  maxLines: number,
): Component {
  if (context.expanded) return new Text(text, 0, 0);
  return new Preview(
    text,
    maxLines,
    keep,
    (hidden) =>
      `${theme.fg("muted", `... (${hidden} ${keep === "end" ? "earlier" : "more"} lines,`)} ` +
      `${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
  );
}

function bash(command: string): string {
  return highlightCode(command.replace(/\t/g, "   ").trimEnd(), "bash").join(
    "\n",
  );
}

/** One-line commands follow the title as in the bash row; longer scripts go below it. */
function commandCall(
  header: string,
  command: unknown,
  theme: Theme,
  context: Context,
): Component {
  const container = new Container();
  const code = typeof command === "string" ? command.trim() : "";
  if (!code) {
    container.addChild(new Text(`${header} ${theme.fg("muted", "...")}`, 0, 0));
  } else if (!code.includes("\n")) {
    container.addChild(
      new Text(`${header} ${theme.fg("muted", "$")} ${bash(code)}`, 0, 0),
    );
  } else {
    container.addChild(new Text(header, 0, 0));
    container.addChild(
      block(bash(code), theme, context, "start", COMMAND_PREVIEW_LINES),
    );
  }
  return container;
}

/** The `[stdout]` and `[stderr]` labels of the live preview, and bracketed notes, in their own colors. */
function styleOutput(lines: string[], theme: Theme, color: Color): string {
  return lines
    .map((raw) => {
      const line = cleanLine(raw);
      if (line === "[stderr]") return theme.fg("warning", line);
      if (line === "[stdout]") return theme.fg("dim", line);
      return theme.fg(color, line);
    })
    .join("\n");
}

function statusIcon(theme: Theme, ok: boolean, aborted = false): string {
  if (aborted) return theme.fg("muted", "⊘");
  return ok ? theme.fg("success", "✓") : theme.fg("error", "✗");
}

/** Output preview, notes, status and timer, in that order; empty parts are left out. */
function resultRows(
  theme: Theme,
  context: Context,
  parts: {
    output: string[];
    keep: "start" | "end";
    outputColor?: Color;
    notes?: string[];
    status?: string;
    timer?: string;
  },
): Component {
  const container = new Container();
  while (parts.output.length && !parts.output.at(-1)?.trim())
    parts.output.pop();
  if (parts.output.length) {
    container.addChild(new Spacer(1));
    container.addChild(
      block(
        styleOutput(parts.output, theme, parts.outputColor ?? "toolOutput"),
        theme,
        context,
        parts.keep,
        OUTPUT_PREVIEW_LINES,
      ),
    );
  }
  const footer = [
    ...(parts.notes ?? []).map((note) => theme.fg("warning", cleanLine(note))),
    ...(parts.status || parts.timer
      ? [
          [parts.status, parts.timer && theme.fg("muted", parts.timer)]
            .filter(Boolean)
            .join(theme.fg("dim", " · ")),
        ]
      : []),
  ];
  if (footer.length) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(footer.join("\n"), 0, 0));
  }
  return container;
}

export const remoteRenderers: Renderers<RemoteArgs> = {
  renderCall(args, theme, context) {
    startTimer(context);
    let header = `${title(theme, "remote")} ${theme.fg("accent", String(args?.host ?? "..."))}`;
    if (args?.cwd) header += theme.fg("muted", `:${args.cwd}`);
    if (args?.timeout)
      header += theme.fg("muted", ` (timeout ${args.timeout}s)`);
    return commandCall(header, args?.command, theme, context);
  },
  renderResult(result, { isPartial }, theme, context) {
    const timer = timerText(context, isPartial);
    const lines = textOf(result).split("\n");
    const details = result.details as RemoteDetails | undefined;
    if (isPartial || !details?.status)
      return resultRows(theme, context, {
        output: lines,
        keep: "end",
        outputColor: !isPartial && context.isError ? "error" : "toolOutput",
        timer,
      });
    // The execute step appended the notes and one status line; show them styled instead.
    const output = lines.slice(0, -(details.notes.length + 1));
    const ok = !context.isError;
    let status = `${statusIcon(theme, ok, details.status.startsWith("aborted"))} ${theme.fg(ok ? "success" : "error", details.status)}`;
    if (details.cwd) status += theme.fg("dim", ` · ${details.cwd}`);
    return resultRows(theme, context, {
      output,
      keep: "end",
      notes: details.notes,
      status,
      timer,
    });
  },
};

export const syncRenderers: Renderers<SyncArgs> = {
  renderCall(args, theme, context) {
    startTimer(context);
    const host = String(args?.host ?? "...");
    const local = theme.fg("toolOutput", String(args?.local ?? "..."));
    const remote = `${theme.fg("accent", host)}${theme.fg("muted", ":")}${theme.fg("toolOutput", String(args?.remote ?? "..."))}`;
    const arrow = theme.fg("muted", " → ");
    const route =
      args?.direction === "pull"
        ? `${remote}${arrow}${local}`
        : `${local}${arrow}${remote}`;
    const flags = [
      String(args?.direction ?? ""),
      args?.mode && args.mode !== "overwrite" ? String(args.mode) : "",
      args?.dry_run ? "dry run" : "",
      args?.exclude?.length ? `${args.exclude.length} excludes` : "",
    ].filter(Boolean);
    return new Text(
      `${title(theme, "remote_sync")} ${route}${flags.length ? theme.fg("muted", ` (${flags.join(", ")})`) : ""}`,
      0,
      0,
    );
  },
  renderResult(result, { isPartial }, theme, context) {
    const timer = timerText(context, isPartial);
    const lines = textOf(result).split("\n");
    const details = result.details as SyncDetails | undefined;
    if (isPartial || !details?.status)
      return resultRows(theme, context, {
        output: lines,
        keep: "end",
        outputColor: !isPartial && context.isError ? "error" : "toolOutput",
        timer,
      });
    const ok = !context.isError;
    // The final line of the text is the `[rsync ...]` status that this row restyles.
    return resultRows(theme, context, {
      output: lines.slice(0, -1),
      keep: "end",
      status: `${statusIcon(theme, ok)} ${theme.fg(ok ? "success" : "error", details.status)}`,
      timer,
    });
  },
};

const STATE_STYLES: Record<JobState, { color: Color; icon: string }> = {
  completed: { color: "success", icon: "✓" },
  failed: { color: "error", icon: "✗" },
  active: { color: "warning", icon: "…" },
  unknown: { color: "muted", icon: "?" },
};

export const jobRenderers: Renderers<JobArgs> = {
  renderCall(args, theme, context) {
    startTimer(context);
    const action = String(args?.action ?? "...");
    let header = `${title(theme, "remote_job")} ${theme.fg("accent", action)}`;
    const id = typeof args?.id === "string" ? args.id : undefined;
    const host = typeof args?.host === "string" ? args.host : undefined;
    const detail = (text: string) => ` ${theme.fg("muted", text)}`;
    if (action === "submit") {
      header += detail(
        [
          host,
          args?.backend && String(args.backend),
          args?.name && `"${args.name}"`,
        ]
          .filter(Boolean)
          .join(" "),
      );
      return commandCall(header, args?.input, theme, context);
    }
    if (action === "transfer") {
      header += ` ${theme.fg("toolOutput", `${host ?? "..."}:${args?.source ?? "..."}`)}${theme.fg("muted", " → ")}${theme.fg("toolOutput", `${args?.to ?? "..."}:${args?.dest ?? "..."}`)}`;
    } else {
      if (id) header += detail(id.slice(0, 8));
      if (host) header += detail(`@${host}`);
      if (action === "wait" && args?.timeout)
        header += detail(`(timeout ${args.timeout}s)`);
      if (action === "logs") {
        const options = [
          args?.lines && `lines=${args.lines}`,
          args?.offset !== undefined && `offset=${args.offset}`,
          args?.pattern && `/${args.pattern}/`,
        ].filter(Boolean);
        if (options.length) header += detail(options.join(" "));
      }
      if (action === "forget" && args?.finished) header += detail("finished");
    }
    return new Text(header, 0, 0);
  },
  renderResult(result, { isPartial }, theme, context) {
    const timer = timerText(context, isPartial);
    const lines = textOf(result).split("\n");
    const state = (result.details as JobDetails | undefined)?.state;
    if (state && !isPartial) {
      // A status line is short; color it by what it means and keep any hint below it.
      const [line = "", ...rest] = lines;
      const style = STATE_STYLES[state];
      return resultRows(theme, context, {
        output: [],
        keep: "start",
        notes: rest.filter((note) => note.trim()),
        status: theme.fg(style.color, `${style.icon} ${cleanLine(line)}`),
        timer,
      });
    }
    return resultRows(theme, context, {
      output: lines,
      // Logs end with the newest lines; a list starts with the newest job.
      keep:
        (context.args as Partial<JobArgs>)?.action === "logs" ? "end" : "start",
      outputColor: !isPartial && context.isError ? "error" : "toolOutput",
      timer,
    });
  },
};
