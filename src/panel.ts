/**
 * The `/remote` overlay: one screen with a Connections tab and a Jobs tab. It reads
 * the same data as the text fallback and runs every action through `PanelActions`,
 * so the command handler owns SSH and job access and this module owns presentation
 * and keys.
 */
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type KeybindingsManager,
} from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  JOB_STATE_STYLES,
  cleanLine,
  jobTime,
  jobsSummary,
  logLine,
  padCell,
  type JobRow,
} from "./render.ts";

export interface ConnectionRow {
  host: string;
  /** The master pid when it answered; absent for a stale socket. */
  pid?: number;
  cwd?: string;
  /** Why the state could not be read; the host then shows `?`. */
  error?: string;
}

export interface PanelData {
  connections: ConnectionRow[];
  jobs: JobRow[];
}

export interface PanelActions {
  /** Both lists, for the first frame. */
  load(signal?: AbortSignal): Promise<PanelData>;
  connections(signal?: AbortSignal): Promise<ConnectionRow[]>;
  jobs(signal?: AbortSignal): Promise<JobRow[]>;
  disconnect(host: string, signal?: AbortSignal): Promise<string>;
  disconnectAll(signal?: AbortSignal): Promise<string[]>;
  /** Remove sockets whose master died; returns the hosts it removed. */
  prune(signal?: AbortSignal): Promise<string[]>;
  logs(job: JobRow, signal?: AbortSignal): Promise<string>;
  cancel(job: JobRow, signal?: AbortSignal): Promise<string>;
  forgetFinished(signal?: AbortSignal): Promise<string>;
}

export type PanelTab = "connections" | "jobs";

export interface PanelOptions {
  tab: PanelTab;
  /** Load fresh data when the panel opens. Tests pass false with fixed data. */
  load?: boolean;
}

const LIST_ROWS = 10;
const PREVIEW_ROWS = 12;

const HELP: Record<PanelTab, string> = {
  connections:
    "↑↓ select · d disconnect · D disconnect all · r refresh · tab jobs · q close",
  jobs: "↑↓ select · enter logs · c cancel · f forget finished · r refresh · tab connections · q close",
};

/** First row of a window that keeps the selection visible. */
function windowStart(selected: number, total: number): number {
  if (total <= LIST_ROWS) return 0;
  const half = Math.floor(LIST_ROWS / 2);
  return Math.min(Math.max(0, selected - half), total - LIST_ROWS);
}

export class RemotePanel implements Component {
  private tab: PanelTab;
  private connections: ConnectionRow[];
  private jobs: JobRow[];
  private readonly selected = { connections: 0, jobs: 0 };
  private message?: { text: string; level: "info" | "warning" | "error" };
  private busy?: string;
  /** Latest log preview; Esc returns to the list, up/down scrolls through fetched lines. */
  private preview?: { title: string; lines: string[]; offset: number };
  private readonly controller = new AbortController();
  private closed = false;
  private width?: number;
  private lines?: string[];

  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly requestRender: () => void;
  private readonly done: (result?: string) => void;
  private readonly actions: PanelActions;

  constructor(
    theme: Theme,
    keybindings: KeybindingsManager,
    requestRender: () => void,
    done: (result?: string) => void,
    actions: PanelActions,
    data: PanelData,
    options: PanelOptions,
  ) {
    this.theme = theme;
    this.keybindings = keybindings;
    this.requestRender = requestRender;
    this.done = done;
    this.actions = actions;
    this.tab = options.tab;
    this.connections = data.connections;
    this.jobs = data.jobs;
    if (options.load ?? false) void this.reload();
  }

  render(width: number): string[] {
    if (this.width === width && this.lines) return this.lines;
    this.width = width;
    const lines: string[] = [];
    const push = (line = "") =>
      lines.push(truncateToWidth(line, Math.max(0, width)));
    const { theme } = this;

    const tabLabel = (tab: PanelTab, label: string) =>
      this.tab === tab
        ? theme.fg("accent", theme.bold(` ${label} `))
        : theme.fg("muted", ` ${label} `);
    push(
      `${theme.fg("toolTitle", theme.bold("remote"))}${tabLabel("connections", "Connections")}${theme.fg("dim", "|")}${tabLabel("jobs", "Jobs")}`,
    );
    push(theme.fg("borderMuted", "─".repeat(Math.max(0, width))));

    if (this.preview) {
      push(theme.fg("accent", theme.bold(this.preview.title)));
      const end = Math.min(
        this.preview.lines.length,
        this.preview.offset + PREVIEW_ROWS,
      );
      const visible = this.preview.lines
        .slice(this.preview.offset, end)
        .map((line) => logLine(line, undefined, theme));
      for (const line of visible) push(line);
      const scrollable = this.preview.lines.length > PREVIEW_ROWS;
      const range = scrollable
        ? `lines ${this.preview.offset + 1}-${end} of ${this.preview.lines.length} · `
        : "";
      push(
        theme.fg(
          "muted",
          `${range}${scrollable ? "↑↓ scroll · " : ""}esc back · q close`,
        ),
      );
      return (this.lines = lines);
    }

    if (this.busy) push(theme.fg("warning", `… ${this.busy}`));
    else if (this.message) {
      const color =
        this.message.level === "error"
          ? "error"
          : this.message.level === "warning"
            ? "warning"
            : "success";
      // One array element per terminal line: a "\n" inside a line breaks the
      // TUI's line-height calculation.
      for (const line of this.message.text.split("\n"))
        push(theme.fg(color, line));
    }
    if (this.busy || this.message) push();

    if (this.tab === "connections") this.renderConnections(push);
    else this.renderJobs(push);

    push();
    push(theme.fg("dim", HELP[this.tab]));
    return (this.lines = lines);
  }

  private renderConnections(push: (line?: string) => void): void {
    const { theme } = this;
    if (!this.connections.length) {
      push(theme.fg("muted", "No connections opened by Pi."));
      return;
    }
    const width = Math.max(
      0,
      ...this.connections.map((row) => visibleWidth(row.host)),
    );
    const start = windowStart(
      this.selected.connections,
      this.connections.length,
    );
    const end = Math.min(this.connections.length, start + LIST_ROWS);
    for (let index = start; index < end; index++) {
      const row = this.connections[index]!;
      const mark =
        index === this.selected.connections ? theme.fg("accent", "› ") : "  ";
      const host = padCell(theme.fg("accent", row.host), width);
      const scope = row.error
        ? theme.fg("warning", `? ${cleanLine(row.error)}`)
        : row.pid !== undefined
          ? theme.fg("success", `● master ${row.pid}`)
          : theme.fg("muted", "○ stale");
      const cwd = row.cwd ? theme.fg("dim", `  ${cleanLine(row.cwd)}`) : "";
      push(`${mark}${host}  ${scope}${cwd}`);
    }
    if (this.connections.length > LIST_ROWS)
      push(
        theme.fg(
          "dim",
          `rows ${start + 1}-${end} of ${this.connections.length}`,
        ),
      );
  }

  private renderJobs(push: (line?: string) => void): void {
    const { theme } = this;
    if (!this.jobs.length) {
      push(theme.fg("muted", "No registered jobs."));
      return;
    }
    const cells = this.jobs.map((row) => {
      const style = JOB_STATE_STYLES[row.kind];
      return {
        state: theme.fg(style.color, `${style.icon} ${row.label}`),
        name: cleanLine(row.name),
        host: theme.fg("accent", `@${row.host}`),
        time: theme.fg("muted", jobTime(row)),
        note: row.note ? theme.fg("muted", `# ${cleanLine(row.note)}`) : "",
      };
    });
    const column = (key: "state" | "name" | "host" | "time") =>
      Math.max(0, ...cells.map((cell) => visibleWidth(cell[key])));
    const widths = {
      state: column("state"),
      name: column("name"),
      host: column("host"),
      time: column("time"),
    };
    const start = windowStart(this.selected.jobs, this.jobs.length);
    const end = Math.min(this.jobs.length, start + LIST_ROWS);
    for (let index = start; index < end; index++) {
      const cell = cells[index]!;
      const mark =
        index === this.selected.jobs ? theme.fg("accent", "› ") : "  ";
      const time = cell.note ? padCell(cell.time, widths.time) : cell.time;
      const columns = [
        padCell(cell.state, widths.state),
        padCell(cell.name, widths.name),
        padCell(cell.host, widths.host),
        time,
        ...(cell.note ? [cell.note] : []),
      ]
        .filter((part) => part !== "")
        .join("  ");
      push(`${mark}${columns}`);
    }
    push(
      theme.fg("dim", `rows ${start + 1}-${end} of ${this.jobs.length}`) +
        theme.fg("dim", " · ") +
        jobsSummary(this.jobs, theme, false),
    );
  }

  handleInput(data: string): void {
    if (this.busy) {
      // An SSH call may take seconds; the panel can still be closed, and the
      // abandoned action only updates state that nothing renders any more.
      if (
        this.keybindings.matches(data, "tui.select.cancel") ||
        matchesKey(data, "q")
      )
        this.close();
      return;
    }
    if (this.preview) {
      if (matchesKey(data, "q")) {
        this.close();
        return;
      }
      if (this.keybindings.matches(data, "tui.select.up")) {
        this.scrollPreview(-1);
        return;
      }
      if (this.keybindings.matches(data, "tui.select.down")) {
        this.scrollPreview(1);
        return;
      }
      if (
        matchesKey(data, Key.escape) ||
        this.keybindings.matches(data, "tui.select.confirm")
      ) {
        this.preview = undefined;
        this.changed();
      }
      return;
    }
    if (
      this.keybindings.matches(data, "tui.select.cancel") ||
      matchesKey(data, "q")
    ) {
      this.close();
      return;
    }
    if (
      matchesKey(data, Key.left) ||
      matchesKey(data, Key.right) ||
      matchesKey(data, "shift+tab") ||
      this.keybindings.matches(data, "tui.input.tab")
    ) {
      this.switchTab();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.move(-1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down")) {
      this.move(1);
      return;
    }
    if (this.tab === "connections") this.connectionKey(data);
    else this.jobKey(data);
  }

  private connectionKey(data: string): void {
    const row = this.connections[this.selected.connections];
    const signal = this.controller.signal;
    if (matchesKey(data, "d") && row) {
      void this.run(`Closing ${row.host}…`, async () => {
        const text = await this.actions.disconnect(row.host, signal);
        this.connections = await this.actions.connections(signal);
        this.clampSelection();
        return `${row.host}: ${text}`;
      });
      return;
    }
    if (matchesKey(data, "shift+d")) {
      void this.run("Closing every connection…", async () => {
        const text = await this.actions.disconnectAll(signal);
        this.connections = await this.actions.connections(signal);
        this.clampSelection();
        return text.join("\n") || "No connections to close.";
      });
      return;
    }
    if (matchesKey(data, "r")) {
      void this.run("Refreshing connections…", async () => {
        const removed = await this.actions.prune(signal);
        this.connections = await this.actions.connections(signal);
        this.clampSelection();
        return removed.length
          ? `Removed stale sockets: ${removed.join(", ")}`
          : "No stale sockets. Live connections left unchanged.";
      });
    }
  }

  private jobKey(data: string): void {
    const row = this.jobs[this.selected.jobs];
    const signal = this.controller.signal;
    if (this.keybindings.matches(data, "tui.select.confirm") && row) {
      void this.run(`Reading logs of "${row.name}"…`, async () => {
        const text = await this.actions.logs(row, signal);
        const lines = text.split("\n");
        this.preview = {
          title: `"${cleanLine(row.name)}" @${row.host} · logs`,
          lines,
          offset: Math.max(0, lines.length - PREVIEW_ROWS),
        };
        return undefined;
      });
      return;
    }
    if (matchesKey(data, "c") && row) {
      if (row.kind !== "active") {
        this.message = {
          text: "Only a running or pending job can be cancelled.",
          level: "warning",
        };
        this.changed();
        return;
      }
      void this.run(`Cancelling "${row.name}"…`, async () => {
        const text = await this.actions.cancel(row, signal);
        this.jobs = await this.actions.jobs(signal);
        this.clampSelection();
        return text;
      });
      return;
    }
    if (matchesKey(data, "f")) {
      void this.run("Forgetting finished jobs…", async () => {
        const text = await this.actions.forgetFinished(signal);
        this.jobs = await this.actions.jobs(signal);
        this.clampSelection();
        return text;
      });
      return;
    }
    if (matchesKey(data, "r")) {
      void this.run("Refreshing jobs…", async () => {
        this.jobs = await this.actions.jobs(signal);
        this.clampSelection();
        return "Refreshed.";
      });
    }
  }

  /** Run one action with a loading label and a single result message. */
  private async run(
    label: string,
    work: () => Promise<string | undefined>,
  ): Promise<void> {
    if (this.busy || this.closed) return;
    this.busy = label;
    this.message = undefined;
    this.changed();
    try {
      const text = await work();
      if (text) this.message = { text, level: "info" };
    } catch (error) {
      this.message = {
        text: error instanceof Error ? error.message : String(error),
        level: "error",
      };
    } finally {
      this.busy = undefined;
      this.changed();
    }
  }

  private async reload(): Promise<void> {
    const signal = this.controller.signal;
    await this.run("Loading connections and jobs…", async () => {
      const data = await this.actions.load(signal);
      this.connections = data.connections;
      this.jobs = data.jobs;
      this.clampSelection();
      return undefined;
    });
  }

  private scrollPreview(direction: 1 | -1): void {
    if (!this.preview) return;
    const maxOffset = Math.max(0, this.preview.lines.length - PREVIEW_ROWS);
    const next = Math.min(
      maxOffset,
      Math.max(0, this.preview.offset + direction),
    );
    if (next === this.preview.offset) return;
    this.preview.offset = next;
    this.changed();
  }

  /** With two tabs, every switch key goes to the other one. */
  private switchTab(): void {
    this.tab = this.tab === "connections" ? "jobs" : "connections";
    this.message = undefined;
    this.changed();
  }

  private move(direction: 1 | -1): void {
    const total =
      this.tab === "connections" ? this.connections.length : this.jobs.length;
    if (!total) return;
    const key = this.tab === "connections" ? "connections" : "jobs";
    this.selected[key] = (this.selected[key] + direction + total) % total;
    this.changed();
  }

  private clampSelection(): void {
    const clamp = (index: number, total: number) =>
      total ? Math.min(index, total - 1) : 0;
    this.selected.connections = clamp(
      this.selected.connections,
      this.connections.length,
    );
    this.selected.jobs = clamp(this.selected.jobs, this.jobs.length);
  }

  private changed(): void {
    this.width = undefined;
    this.lines = undefined;
    if (!this.closed) this.requestRender();
  }

  invalidate(): void {
    this.changed();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    this.done(undefined);
  }
}

/**
 * An overlay gets no background or border of its own, so the chat shows through the
 * panel. This frame fills every line with the tool background and draws a border,
 * while keys and content stay in `RemotePanel`.
 */
export class PanelFrame implements Component {
  private readonly panel: RemotePanel;
  private readonly theme: Theme;
  private width?: number;
  private innerLines?: string[];
  private lines?: string[];

  constructor(panel: RemotePanel, theme: Theme) {
    this.panel = panel;
    this.theme = theme;
  }

  render(width: number): string[] {
    const innerWidth = Math.max(1, width - 4);
    // The panel caches per width and returns the same array until its state changes,
    // so identity is the signal that this frame must be redrawn. Its own
    // `changed()` cannot reach this component's cache.
    const inner = this.panel.render(innerWidth);
    if (this.width === width && this.innerLines === inner && this.lines)
      return this.lines;
    this.width = width;
    this.innerLines = inner;
    const theme = this.theme;
    const fill = (text: string) => theme.bg("toolPendingBg", text);
    const border = (text: string) => fill(theme.fg("borderMuted", text));
    const clipped = (line: string) => truncateToWidth(line, Math.max(0, width));
    const lines = [clipped(border(`╭${"─".repeat(Math.max(0, width - 2))}╮`))];
    for (const line of inner) {
      const padded =
        line + " ".repeat(Math.max(0, innerWidth - visibleWidth(line)));
      lines.push(
        clipped(
          fill(
            `${theme.fg("borderMuted", "│")} ${padded} ${theme.fg("borderMuted", "│")}`,
          ),
        ),
      );
    }
    lines.push(clipped(border(`╰${"─".repeat(Math.max(0, width - 2))}╯`)));
    return (this.lines = lines);
  }

  handleInput(data: string): void {
    this.panel.handleInput(data);
  }

  invalidate(): void {
    this.width = undefined;
    this.innerLines = undefined;
    this.lines = undefined;
    this.panel.invalidate();
  }
}
