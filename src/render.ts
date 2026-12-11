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
  type AgentToolUpdateCallback,
  type Theme,
  type ToolDefinition,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { pathToFileURL } from "node:url";
import {
  Container,
  Spacer,
  Text,
  getCapabilities,
  hyperlink,
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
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
  timeout: number;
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
  exclude: string[];
  mode: unknown;
  timeout: number;
  lines: number;
  offset: number;
  pattern: string;
  finished: boolean;
}

const COMMAND_PREVIEW_LINES = 6;
/** Longer than most one-line commands; still one line, but the row must not fill the screen. */
const COMMAND_INLINE_CHARS = 160;
const OUTPUT_PREVIEW_LINES = 8;
const LIST_PREVIEW_LINES = 12;
const PREVIEW_INTERVAL_MS = 100;

/**
 * The label that marks a change of stream in the live preview. It starts a new line
 * when the preview does not end one, so it never glues itself to the previous output.
 */
function streamLabel(
  last: "stdout" | "stderr" | undefined,
  next: "stdout" | "stderr",
  preview: string,
): string {
  if (last === next) return "";
  return `${preview && !preview.endsWith("\n") ? "\n" : ""}[${next}]\n`;
}

/**
 * Show the newest output in the row at most ten times per second. A live progress line
 * changes far faster than a terminal can use, and every update redraws the row.
 */
export function previewUpdates<TDetails>(
  onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
  details: () => TDetails,
) {
  let streamed = "";
  let lastStream: "stdout" | "stderr" | undefined;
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
  const push = (text: string) => {
    streamed = (streamed + text).slice(-8192);
    pending = streamed;
    if (timer) return;
    const wait = PREVIEW_INTERVAL_MS - (Date.now() - last);
    if (wait <= 0) flush();
    else timer = setTimeout(flush, wait);
  };
  return {
    pushStream(chunk: string, stream: "stdout" | "stderr") {
      // A plain stdout call has no labels; a switch marks which side is speaking,
      // so stderr text does not stay styled after stdout resumes.
      if (stream === "stderr" && lastStream !== "stderr")
        push(streamLabel(lastStream, "stderr", streamed));
      else if (stream === "stdout" && lastStream === "stderr")
        push(streamLabel(lastStream, "stdout", streamed));
      lastStream = stream;
      push(chunk);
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

export interface RemoteDetails {
  host: string;
  exitCode?: number | null;
  /** The directory the command ran in, once it is known; shown while the call runs too. */
  cwd?: string;
  detached?: boolean;
  /** `exit 0`, `timed out; remote state unknown`, ... Absent while the call runs. */
  status?: string;
  /** Bracketed notes between the output and the final status line of `content`. */
  notes?: string[];
}

/** The numbers rsync's `--stats` block reports, in bytes and files. */
export interface SyncStats {
  files?: number;
  sent?: number;
  received?: number;
  /** Seconds the copy took, from the tool call. */
  durationMs?: number;
}

export interface SyncDetails {
  host: string;
  exitCode?: number | null;
  timedOut?: boolean;
  aborted?: boolean;
  /** The output cache limit was reached; the copy still completed. */
  limited?: boolean;
  /** `ok`, `dry run; nothing was copied`, ... Absent while the copy runs. */
  status?: string;
  /** Which way the copy went; a pull's transfer volume is in `received`. */
  direction?: "push" | "pull";
  excludes?: string[];
  dryRun?: boolean;
  /** Dry run: the first changed paths, for the collapsed row. */
  changes?: string[];
  /** Dry run: how many paths would change, which can exceed the listed ones. */
  changed?: number;
  /** Bracketed notes appended after the sync output (cache paths, cache limit). */
  notes?: string[];
  stats?: SyncStats;
}

/** What a status line means; set for `status` and `wait`, and per row in `list`. */
export type JobState = "completed" | "failed" | "active" | "unknown";

export interface JobRow {
  id: string;
  name: string;
  host: string;
  backend: string;
  /** The remote state line, as reported. */
  state: string;
  /** The state word alone, for the table. */
  label: string;
  /** How the state line is colored. */
  kind: JobState;
  foreign: boolean;
  created?: string;
  note?: string;
}

export interface JobDetails {
  action?: string;
  id?: string;
  name?: string;
  host?: string;
  backend?: string;
  /** transfer: the destination alias. */
  to?: string;
  mode?: string;
  excludes?: number;
  /** status and wait: what the state line means. */
  state?: JobState;
  /** A finished line, already readable. */
  status?: string;
  /** Extra lines below the status line. */
  notes?: string[];
  /** submit and transfer: the remote answer (a Slurm id, or nothing). */
  jobInfo?: string;
  /** transfer: the preflight report. */
  report?: string[];
  /** forget: how many local records were removed. */
  removed?: number;
  /** list: the jobs. */
  jobs?: JobRow[];
}

interface CacheEntry {
  key: string;
  component: Component;
}

interface RowState {
  startedAt?: number;
  endedAt?: number;
  ticker?: NodeJS.Timeout;
  /** Rendered blocks by slot, so a redrawn row does not rewrap unchanged text. */
  blocks?: Map<string, CacheEntry>;
  /** Highlighted command text, keyed by the command it came from. */
  command?: { key: string; text: string };
}

/** Tickers of rows that never rendered their final result; cleared when the session ends. */
const activeTickers = new Set<NodeJS.Timeout>();

/** Stop every elapsed-time ticker; a row that was abandoned must not keep redrawing. */
export function stopRenderTimers(): void {
  for (const ticker of activeTickers) clearInterval(ticker);
  activeTickers.clear();
}

/** `4.2s` below a minute, then `1m 30s` and `2h 3m 4s`, as the built-in rows. */
function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${total % 60}s`;
}

/** `812 B`, `1.2 KiB`, `3.4 MiB`, as the tables and the log footer read them. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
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
      activeTickers.add(state.ticker);
    }
    return state.startedAt === undefined
      ? undefined
      : `Elapsed ${formatDuration(Date.now() - state.startedAt)}`;
  }
  if (state.ticker) {
    clearInterval(state.ticker);
    activeTickers.delete(state.ticker);
    state.ticker = undefined;
  }
  // A result stored before durations were recorded still shows a time.
  state.endedAt ??= Date.now();
  const elapsed =
    context.durationMs ??
    (state.startedAt === undefined
      ? undefined
      : state.endedAt - state.startedAt);
  return elapsed === undefined ? undefined : `Took ${formatDuration(elapsed)}`;
}

/**
 * Remote output can carry colors, cursor movement and carriage-return progress bars. Keep the
 * latest state of a rewritten line and drop the escape sequences, so the theme colors hold.
 */
export function cleanLine(line: string): string {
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

/** A local path that a terminal can open on click, when the terminal supports it. */
function fileLink(path: string): string {
  if (!getCapabilities().hyperlinks) return path;
  return hyperlink(path, pathToFileURL(path).href);
}

/**
 * Link the absolute paths in a note. A `~` path has no file URL, and a `http(s)://`
 * segment is not a file, so both stay plain text.
 */
function linkPaths(text: string): string {
  return text.replace(/(?<![\w:/~])\/[^\s,;:()[\]'"]+/g, (path) =>
    fileLink(path),
  );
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

/**
 * A block that is only rebuilt when its text or expanded state changes. Redrawing for the
 * elapsed timer must not rewrap and re-highlight the whole output.
 */
function cachedBlock(
  slot: string,
  text: string,
  theme: Theme,
  context: Context,
  keep: "start" | "end",
  maxLines: number,
): Component {
  const state = context.state as RowState;
  const blocks = (state.blocks ??= new Map());
  const key = `${context.expanded ? "1" : "0"}\0${text}`;
  const found = blocks.get(slot);
  if (found?.key === key) return found.component;
  const component = block(text, theme, context, keep, maxLines);
  blocks.set(slot, { key, component });
  return component;
}

/** Highlight a bash command once, however often the row is redrawn. */
function bash(command: string, context: Context): string {
  const state = context.state as RowState;
  const code = command.replace(/\t/g, "   ").trimEnd();
  if (state.command?.key === code) return state.command.text;
  const text = highlightCode(code, "bash").join("\n");
  state.command = { key: code, text };
  return text;
}

/** One-line commands follow the title as in the bash row; long or multi-line scripts go below it. */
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
  } else if (!code.includes("\n") && code.length <= COMMAND_INLINE_CHARS) {
    container.addChild(
      new Text(
        `${header} ${theme.fg("muted", "$")} ${bash(code, context)}`,
        0,
        0,
      ),
    );
  } else if (!code.includes("\n")) {
    // One very long line still wraps over many screen rows; fold it like a script.
    container.addChild(new Text(header, 0, 0));
    container.addChild(
      cachedBlock(
        "command",
        `${theme.fg("muted", "$")} ${bash(code, context)}`,
        theme,
        context,
        "start",
        COMMAND_PREVIEW_LINES,
      ),
    );
  } else {
    container.addChild(new Text(header, 0, 0));
    container.addChild(
      cachedBlock(
        "command",
        bash(code, context),
        theme,
        context,
        "start",
        COMMAND_PREVIEW_LINES,
      ),
    );
  }
  return container;
}

/**
 * Style output, tracking where stderr starts. Only a switch to stderr is marked, so plain
 * stdout has no label rows; the error part gets a warning color and a soft left bar.
 */
function styleOutput(lines: string[], theme: Theme, color: Color): string {
  let inStderr = false;
  return lines
    .map((raw) => {
      const line = cleanLine(raw);
      if (line === "[stderr]") {
        inStderr = true;
        return theme.fg("warning", line);
      }
      if (line === "[stdout]") {
        inStderr = false;
        return theme.fg("dim", line);
      }
      return inStderr
        ? theme.fg("warning", `│ ${line}`)
        : theme.fg(color, line);
    })
    .join("\n");
}

/** A bracketed note of `content`, as an icon and a colored line; paths become clickable. */
function noteLine(note: string, theme: Theme): string {
  const text = cleanLine(note);
  const warning =
    /^\[warning\]|truncated|showing last|exceeded|cache limit|background process|no longer|unavailable|cleared/i.test(
      text,
    );
  const body = (
    /^\[warning\]/i.test(text) ? text.replace(/^\[warning\]\s*/i, "") : text
  ).replace(/^\[(.*)\]$/s, "$1");
  const color: Color = warning ? "warning" : "muted";
  return `${theme.fg(color, warning ? "⚠" : "ℹ")} ${theme.fg(color, linkPaths(body))}`;
}

function noteLines(notes: string[], theme: Theme): string[] {
  return notes
    .flatMap((note) => note.split("\n"))
    .filter((note) => note.trim())
    .map((note) => noteLine(note, theme));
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
    output?: string[];
    keep?: "start" | "end";
    outputColor?: Color;
    notes?: string[];
    /** Put the status line above the notes, as for a wait that is still running. */
    statusFirst?: boolean;
    status?: string;
    timer?: string;
  },
): Component {
  const container = new Container();
  const output = [...(parts.output ?? [])];
  while (output.length && !output.at(-1)?.trim()) output.pop();
  if (output.length) {
    container.addChild(new Spacer(1));
    container.addChild(
      cachedBlock(
        "output",
        styleOutput(output, theme, parts.outputColor ?? "toolOutput"),
        theme,
        context,
        parts.keep ?? "end",
        OUTPUT_PREVIEW_LINES,
      ),
    );
  }
  const status = [parts.status, parts.timer && theme.fg("muted", parts.timer)]
    .filter(Boolean)
    .join(theme.fg("dim", " · "));
  const notes = noteLines(parts.notes ?? [], theme);
  if (parts.statusFirst) {
    if (status) {
      container.addChild(new Spacer(1));
      container.addChild(new Text(status, 0, 0));
    }
    if (notes.length) container.addChild(new Text(notes.join("\n"), 0, 0));
  } else {
    if (notes.length) {
      container.addChild(new Spacer(1));
      container.addChild(new Text(notes.join("\n"), 0, 0));
    }
    if (status) {
      container.addChild(new Spacer(1));
      container.addChild(new Text(status, 0, 0));
    }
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
    if (isPartial || !details?.status) {
      const hasOutput = lines.some((line) => line.trim());
      const cwd = details?.cwd;
      return resultRows(theme, context, {
        output: lines,
        keep: "end",
        outputColor: !isPartial && context.isError ? "error" : "toolOutput",
        // A call that has printed nothing yet still says what it is doing and where.
        status: hasOutput
          ? undefined
          : theme.fg(
              "warning",
              `… running${cwd ? ` in ${cleanLine(cwd)}` : ""}`,
            ),
        timer,
      });
    }
    // The execute step appended the notes and one status line; show them styled instead.
    const output = lines.slice(0, -(details.notes?.length ?? 0) - 1);
    const ok = !context.isError;
    const aborted = details.status.startsWith("aborted");
    let status = `${statusIcon(theme, ok, aborted)} ${theme.fg(ok ? "success" : "error", details.status)}`;
    if (details.cwd) status += theme.fg("dim", ` · ${cleanLine(details.cwd)}`);
    return resultRows(theme, context, {
      output,
      keep: "end",
      notes: details.notes,
      status,
      timer,
    });
  },
};

/** `ok · 15 files · 1.2 MiB sent` for the collapsed row. */
function syncSummary(details: SyncDetails): string {
  const parts: string[] = [];
  const stats = details.stats ?? {};
  if (stats.files !== undefined)
    parts.push(`${stats.files} file${stats.files === 1 ? "" : "s"}`);
  // A pull moves the data on the receiving side; its sent bytes are protocol overhead.
  const pull = details.direction === "pull";
  const bytes = pull ? stats.received : stats.sent;
  if (bytes !== undefined) {
    const rate =
      stats.durationMs && stats.durationMs > 0
        ? ` (${formatBytes((bytes / stats.durationMs) * 1000)}/s)`
        : "";
    parts.push(`${formatBytes(bytes)} ${pull ? "received" : "sent"}${rate}`);
  }
  if (details.dryRun && (details.changed ?? details.changes?.length))
    parts.push(`${details.changed ?? details.changes?.length} would change`);
  return parts.join(" · ");
}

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
      args?.mode && args.mode !== "overwrite" ? String(args.mode) : "",
      args?.dry_run ? "dry run" : "",
      args?.exclude?.length ? `${args.exclude.length} excludes` : "",
      args?.timeout ? `timeout ${args.timeout}s` : "",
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
    const aborted = details.aborted === true;
    const summary = syncSummary(details);
    let status = `${statusIcon(theme, ok, aborted)} ${theme.fg(ok ? "success" : "error", details.status)}`;
    if (summary) status += theme.fg("dim", ` · ${summary}`);
    const excludes = details.excludes ?? [];
    // The row restyles the last status line and any trailing notes; drop them from body.
    const body = [...lines];
    if (body.at(-1)?.startsWith("[rsync ")) body.pop();
    const detailNotes = details.notes ?? [];
    if (detailNotes.length) {
      for (let i = detailNotes.length - 1; i >= 0; i--) {
        if (body.at(-1) === detailNotes[i]) body.pop();
      }
    }
    const notes: string[] = detailNotes.length
      ? [...detailNotes]
      : details.limited
        ? [
            "[warning] The output cache limit was reached; the copy itself was not stopped.",
          ]
        : [];
    if (context.expanded) {
      if (excludes.length) notes.push(`excludes: ${excludes.join(", ")}`);
      return resultRows(theme, context, {
        output: body,
        keep: "end",
        notes,
        status,
        timer,
      });
    }
    return resultRows(theme, context, {
      // A dry run is read for its file list; a failed copy for its error; a plain copy
      // only needs the summary.
      output: details.dryRun
        ? (details.changes ?? [])
        : context.isError
          ? body
          : [],
      keep: "start",
      notes,
      status,
      timer,
    });
  },
};

/** State icon and color, shared by the tool rows and the /remote panel. */
export const JOB_STATE_STYLES: Record<
  JobState,
  { color: Color; icon: string }
> = {
  completed: { color: "success", icon: "✓" },
  failed: { color: "error", icon: "✗" },
  active: { color: "warning", icon: "…" },
  unknown: { color: "muted", icon: "?" },
};

function stateCell(kind: JobState, label: string, theme: Theme): string {
  const style = JOB_STATE_STYLES[kind];
  return theme.fg(style.color, `${style.icon} ${label}`);
}

/** Pad a styled cell to a column width, counting only visible characters. */
export function padCell(cell: string, width: number): string {
  return cell + " ".repeat(Math.max(0, width - visibleWidth(cell)));
}

/** How long a job ran, or when it was created, for the table's time column. */
export function jobTime(row: JobRow): string {
  const elapsed = /elapsed=(\d+)s/.exec(row.state);
  if (elapsed) return `${elapsed[1]}s`;
  return row.created ? row.created.slice(0, 16).replace("T", " ") : "";
}

/** The `list` answer as aligned columns; expanded rows keep the full UUID. */
function jobsTable(rows: JobRow[], theme: Theme, expanded: boolean): string {
  const cells = rows.map((row) => {
    const id = expanded ? row.id : row.id.slice(0, 8);
    return {
      id: theme.fg("dim", id),
      state: stateCell(row.kind, row.label, theme),
      // Names and notes come from the job record; keep their escapes out of the terminal.
      name: cleanLine(row.name),
      host: theme.fg("accent", `@${row.host}`),
      time: theme.fg("muted", jobTime(row)),
      note: row.note ? theme.fg("muted", `# ${cleanLine(row.note)}`) : "",
      foreign: row.foreign ? theme.fg("dim", "(not registered here)") : "",
    };
  });
  const width = (key: "id" | "state" | "name" | "host" | "time") =>
    Math.max(0, ...cells.map((cell) => visibleWidth(cell[key])));
  const widths = {
    id: width("id"),
    state: width("state"),
    name: width("name"),
    host: width("host"),
    time: width("time"),
  };
  return cells
    .map((cell) => {
      const trailing = [cell.note, cell.foreign].filter(Boolean);
      const time = trailing.length
        ? padCell(cell.time, widths.time)
        : cell.time;
      return [
        padCell(cell.id, widths.id),
        padCell(cell.state, widths.state),
        padCell(cell.name, widths.name),
        padCell(cell.host, widths.host),
        time,
        ...trailing,
      ]
        .filter((part) => part !== "")
        .join("  ");
    })
    .join("\n");
}

/** One colored line under the list table: how many jobs are in each state. */
export function jobsSummary(
  rows: JobRow[],
  theme: Theme,
  showTotal = true,
): string {
  const finished = rows.filter(
    (row) => row.kind === "completed" || row.kind === "failed",
  ).length;
  const active = rows.filter((row) => row.kind === "active").length;
  const unknown = rows.length - finished - active;
  const parts = [
    showTotal
      ? theme.fg("muted", `${rows.length} job${rows.length === 1 ? "" : "s"}`)
      : "",
    finished || !showTotal ? theme.fg("success", `${finished} finished`) : "",
    active || !showTotal ? theme.fg("warning", `${active} running`) : "",
    unknown ? theme.fg("dim", `${unknown} unknown`) : "",
  ].filter(Boolean);
  return parts.join(theme.fg("dim", " · "));
}

/** What a job call is doing before the remote answer arrives. */
function jobVerb(action: string): string {
  if (action === "wait") return "waiting for";
  if (action === "status") return "checking";
  if (action === "logs") return "reading logs of";
  if (action === "cancel") return "cancelling";
  return action;
}

const LOG_FOOTER = /^\[(.+): (\d+) bytes; next offset (\d+)(.*)\]$/;

/** One log line, with the pattern's matches marked and section headers highlighted. */
export function logLine(
  line: string,
  pattern: string | undefined,
  theme: Theme,
): string {
  const footer = LOG_FOOTER.exec(line);
  if (footer) {
    const [, label, bytes, offset, rest] = footer;
    return theme.fg(
      "dim",
      `${label} · ${formatBytes(Number(bytes))} · next offset ${offset}${rest}`,
    );
  }
  const header = /^==> (.+) <==$/.exec(line);
  if (header) return theme.fg("accent", theme.bold(`==> ${header[1]} <==`));
  const text = cleanLine(line);
  if (!pattern) return theme.fg("toolOutput", text);
  return highlightMatches(text, pattern, theme);
}

/**
 * Mark every match of a Python-style pattern. Each segment is colored on its own,
 * because a nested style's closing sequence would end the outer color after the match.
 * A pattern JavaScript cannot read is left plain.
 */
function highlightMatches(text: string, pattern: string, theme: Theme): string {
  let rx: RegExp;
  try {
    rx = new RegExp(pattern, "g");
  } catch {
    return theme.fg("toolOutput", text);
  }
  let out = "";
  let last = 0;
  for (let match = rx.exec(text); match; match = rx.exec(text)) {
    // An empty match would loop forever and marks nothing.
    if (match[0] === "") {
      rx.lastIndex++;
      continue;
    }
    out += theme.fg("toolOutput", text.slice(last, match.index));
    out += theme.fg("warning", theme.bold(match[0]));
    last = match.index + match[0].length;
  }
  return out + theme.fg("toolOutput", text.slice(last));
}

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
      header += ` ${theme.fg("accent", String(host ?? "..."))}${theme.fg("muted", ":")}${theme.fg("toolOutput", String(args?.source ?? "..."))}${theme.fg("muted", " → ")}${theme.fg("accent", String(args?.to ?? "..."))}${theme.fg("muted", ":")}${theme.fg("toolOutput", String(args?.dest ?? "..."))}`;
      const flags = [
        args?.mode && String(args.mode) !== "overwrite"
          ? String(args.mode)
          : "",
        args?.exclude?.length ? `${args.exclude.length} excludes` : "",
      ].filter(Boolean);
      if (flags.length) header += detail(`(${flags.join(", ")})`);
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
    const details = result.details as JobDetails | undefined;
    const action = String(
      (context.args as Partial<JobArgs>)?.action ?? details?.action ?? "",
    );
    const job = details?.name
      ? `"${cleanLine(details.name)}"${details.host ? theme.fg("muted", ` @${details.host}`) : ""}`
      : "";
    if (isPartial) {
      // `wait` can block for minutes; say which job, not just an 8-character id.
      const status =
        details?.name && ["wait", "status", "logs", "cancel"].includes(action)
          ? theme.fg("warning", `… ${jobVerb(action)} ${job}`)
          : undefined;
      return resultRows(theme, context, {
        output: status ? [] : lines,
        keep: action === "logs" ? "end" : "start",
        status,
        timer,
      });
    }
    if (context.isError) {
      // The call threw: content is the error. No status line may hide it, and every
      // action shows it in the error color.
      return resultRows(theme, context, {
        output: lines,
        keep: "start",
        outputColor: "error",
        timer,
      });
    }
    if (action === "list" && details?.jobs) {
      const container = new Container();
      const notes = noteLines(details.notes ?? [], theme);
      if (details.jobs.length) {
        container.addChild(new Spacer(1));
        container.addChild(
          cachedBlock(
            "jobs",
            jobsTable(details.jobs, theme, context.expanded),
            theme,
            context,
            "start",
            LIST_PREVIEW_LINES,
          ),
        );
        container.addChild(new Spacer(1));
        container.addChild(new Text(jobsSummary(details.jobs, theme), 0, 0));
        if (notes.length) container.addChild(new Text(notes.join("\n"), 0, 0));
      } else {
        // No rows: the answer is one line ("No registered jobs.") and maybe a warning.
        const text = lines
          .filter((line) => line.trim())
          .map((line) =>
            /^\[.*\]$/s.test(line)
              ? noteLine(line, theme)
              : theme.fg("muted", cleanLine(line)),
          );
        container.addChild(new Spacer(1));
        container.addChild(new Text(text.join("\n") || "No jobs.", 0, 0));
      }
      if (timer) {
        container.addChild(new Spacer(1));
        container.addChild(new Text(theme.fg("muted", timer), 0, 0));
      }
      return container;
    }
    if (action === "logs") {
      const pattern = (context.args as Partial<JobArgs>)?.pattern;
      const styled = lines
        .map((line) => logLine(line, pattern, theme))
        .join("\n");
      const container = new Container();
      if (job) container.addChild(new Text(theme.fg("accent", job), 0, 0));
      container.addChild(new Spacer(1));
      container.addChild(
        cachedBlock(
          "logs",
          styled,
          theme,
          context,
          "end",
          OUTPUT_PREVIEW_LINES,
        ),
      );
      if (timer) {
        container.addChild(new Spacer(1));
        container.addChild(new Text(theme.fg("muted", timer), 0, 0));
      }
      return container;
    }
    if (["status", "wait"].includes(action) && details?.state) {
      // A status line is short; color it by what it means and keep the hint below it.
      const [line = ""] = lines;
      const style = JOB_STATE_STYLES[details.state];
      const status =
        theme.fg(style.color, `${style.icon} ${cleanLine(line)}`) +
        (job ? theme.fg("dim", ` · ${job}`) : "");
      return resultRows(theme, context, {
        notes: details.notes,
        statusFirst: true,
        status,
        timer,
      });
    }
    const ok = !context.isError;
    if (action === "submit" || action === "transfer") {
      const what = details?.name ? `"${cleanLine(details.name)}"` : "job";
      const where = details?.host
        ? theme.fg("accent", `@${details.host}`) +
          (details.to
            ? theme.fg("muted", " → ") + theme.fg("accent", details.to)
            : "")
        : "";
      let status = `${statusIcon(theme, ok)} ${theme.fg(ok ? "success" : "error", `started ${what}`)}`;
      if (where) status += ` ${where}`;
      if (details?.backend) status += theme.fg("dim", ` · ${details.backend}`);
      if (details?.mode && details.mode !== "overwrite")
        status += theme.fg("dim", ` · ${details.mode}`);
      if (details?.excludes)
        status += theme.fg("dim", ` · ${details.excludes} excludes`);
      if (details?.jobInfo)
        status += theme.fg("dim", ` · remote ${details.jobInfo}`);
      return resultRows(theme, context, {
        notes: details?.report,
        status,
        timer,
      });
    }
    if (action === "cancel" || action === "forget") {
      const removed = details?.removed;
      const text = details?.status ?? lines.filter(Boolean).join(" ");
      const style: { color: Color; icon: string } =
        action === "forget" && removed === 0
          ? { color: "muted", icon: "⊘" }
          : { color: ok ? "success" : "error", icon: ok ? "✓" : "✗" };
      return resultRows(theme, context, {
        status: `${theme.fg(style.color, style.icon)} ${theme.fg(style.color, cleanLine(text))}`,
        timer,
      });
    }
    return resultRows(theme, context, {
      output: lines,
      keep: "start",
      outputColor: !context.isError ? "toolOutput" : "error",
      timer,
    });
  },
};
