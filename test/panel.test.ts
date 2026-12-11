import assert from "node:assert/strict";
import test from "node:test";
import {
  KeybindingsManager,
  TUI_KEYBINDINGS,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  PanelFrame,
  RemotePanel,
  type ConnectionRow,
  type PanelActions,
  type PanelData,
} from "../src/panel.ts";
import type { JobRow } from "../src/render.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

function setup(
  data: Partial<PanelData> = {},
  overrides: Partial<PanelActions> = {},
  tab: "connections" | "jobs" = "connections",
) {
  const calls: string[] = [];
  const results: Array<string | undefined> = [];
  let renders = 0;
  const complete: PanelData = { connections: [], jobs: [], ...data };
  const actions: PanelActions = {
    load: async () => {
      calls.push("load");
      return complete;
    },
    connections: async () => complete.connections,
    jobs: async () => complete.jobs,
    disconnect: async (host) => {
      calls.push(`disconnect ${host}`);
      return "closed";
    },
    disconnectAll: async () => {
      calls.push("disconnectAll");
      return ["h1: closed"];
    },
    prune: async () => {
      calls.push("prune");
      return ["stale-old"];
    },
    logs: async (job) => {
      calls.push(`logs ${job.id}`);
      return "line one\nline two";
    },
    cancel: async (job) => {
      calls.push(`cancel ${job.id}`);
      return "cancel requested";
    },
    forgetFinished: async () => {
      calls.push("forget");
      return "Removed 2 finished jobs";
    },
    ...overrides,
  };
  const panel = new RemotePanel(
    theme as never,
    keybindings,
    () => renders++,
    (result) => results.push(result),
    actions,
    complete,
    { tab, load: false },
  );
  return { panel, calls, results, renders: () => renders, complete };
}

/** Let the panel's queued action promises settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function visible(panel: RemotePanel, width = 90): string[] {
  return panel
    .render(width)
    .map((line) => line.trimEnd())
    .filter(Boolean);
}

const CONNECTIONS: ConnectionRow[] = [
  { host: "gpu1", pid: 4242, cwd: "/srv/work" },
  { host: "gpu2", cwd: "/data" },
  { host: "gpu3", error: "timeout" },
];

const JOBS: JobRow[] = [
  {
    id: "11111111-2222-3333-4444-555555555555",
    name: "train",
    host: "gpu1",
    backend: "slurm",
    state: "12345 RUNNING",
    label: "RUNNING",
    kind: "active",
    foreign: false,
    created: "2026-01-01T12:00:00Z",
  },
  {
    id: "66666666-7777-8888-9999-aaaaaaaaaaaa",
    name: "sweep",
    host: "gpu2",
    backend: "process",
    state: "completed 0 elapsed=3s ended=2026-01-01T12:00:03Z",
    label: "COMPLETED",
    kind: "completed",
    foreign: false,
    note: "keep the env",
  },
];

test("the connections tab shows the state and the remembered cwd", () => {
  const { panel } = setup({ connections: CONNECTIONS });
  const lines = visible(panel);
  assert.match(lines[0]!, /remote\s+Connections/);
  assert.ok(
    lines.some((line) => /^› gpu1\s+● master 4242\s+\/srv\/work$/.test(line)),
    lines.join("\n"),
  );
  assert.ok(lines.some((line) => line.includes("○ stale")));
  assert.ok(lines.some((line) => line.includes("? timeout")));
  assert.ok(lines.some((line) => line.includes("d disconnect")));
});

test("tab switches to the jobs table and back", () => {
  const { panel } = setup({ jobs: JOBS });
  panel.handleInput("\t");
  const jobs = visible(panel);
  assert.ok(
    jobs.some((line) => line.includes("train") && line.includes("@gpu1")),
  );
  assert.ok(jobs.some((line) => line.includes("# keep the env")));
  assert.ok(jobs.some((line) => line.includes("1 finished")));
  assert.ok(jobs.some((line) => line.includes("1 running")));
  panel.handleInput("\t");
  assert.match(visible(panel)[0]!, /remote\s+Connections/);
});

test("selection moves, and d disconnects the selected host", async () => {
  const { panel, calls, renders } = setup({ connections: CONNECTIONS });
  panel.handleInput("\x1b[B");
  const before = visible(panel);
  assert.ok(before.some((line) => line.startsWith("› gpu2")));
  const rendered = renders();
  panel.handleInput("d");
  await settle();
  assert.deepEqual(calls, ["disconnect gpu2"]);
  const after = visible(panel);
  assert.ok(
    after.some((line) => line.includes("gpu2: closed")),
    after.join("\n"),
  );
  assert.ok(renders() > rendered);
});

test("D closes every connection and r prunes stale sockets", async () => {
  const { panel, calls } = setup({ connections: CONNECTIONS });
  panel.handleInput("D");
  await settle();
  assert.deepEqual(calls, ["disconnectAll"]);
  assert.ok(visible(panel).some((line) => line.includes("h1: closed")));

  panel.handleInput("r");
  await settle();
  assert.deepEqual(calls, ["disconnectAll", "prune"]);
  assert.ok(
    visible(panel).some((line) =>
      line.includes("Removed stale sockets: stale-old"),
    ),
  );
});

test("enter previews a job's logs; escape returns and q closes", async () => {
  const { panel, calls, results } = setup({ jobs: JOBS }, {}, "jobs");
  panel.handleInput("\r");
  await settle();
  assert.deepEqual(calls, [`logs ${JOBS[0]!.id}`]);
  const preview = visible(panel);
  assert.ok(preview.some((line) => line.includes('"train" @gpu1 · logs')));
  assert.ok(preview.some((line) => line.includes("line two")));
  panel.handleInput("\x1b");
  assert.ok(visible(panel).some((line) => line.includes("# keep the env")));

  // From a preview, q closes the whole panel instead of only leaving it.
  panel.handleInput("\r");
  await settle();
  panel.handleInput("q");
  assert.deepEqual(results, [undefined]);
});

test("a multi-line result is pushed as one line per line", async () => {
  const { panel } = setup(
    { connections: CONNECTIONS },
    {
      disconnectAll: async () => ["gpu1: closed", "gpu2: stale socket removed"],
    },
  );
  panel.handleInput("D");
  await settle();
  const lines = visible(panel);
  assert.ok(lines.includes("gpu1: closed"), lines.join("\n"));
  assert.ok(lines.includes("gpu2: stale socket removed"), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("\n")));
});

test("rendering caches by width", () => {
  const { panel } = setup({ connections: CONNECTIONS });
  const first = panel.render(90);
  assert.equal(panel.render(90), first);
  assert.notEqual(panel.render(80), first);
});

test("the overlay frame fills the width, draws borders and forwards keys", () => {
  const { panel, results } = setup({ connections: CONNECTIONS });
  const frame = new PanelFrame(panel, theme as never);
  const lines = frame.render(60);
  assert.ok(lines[0]!.startsWith("╭"), lines[0]);
  assert.ok(lines.at(-1)!.startsWith("╰"), lines.at(-1));
  for (const line of lines)
    assert.equal(visibleWidth(line), 60, JSON.stringify(line));
  assert.ok(lines.some((line) => line.includes("gpu1")));
  frame.handleInput("q");
  assert.deepEqual(results, [undefined]);
});

test("c cancels an active job and refuses a finished one", async () => {
  const { panel, calls } = setup({ jobs: JOBS }, {}, "jobs");
  panel.handleInput("c");
  await settle();
  assert.deepEqual(calls, [`cancel ${JOBS[0]!.id}`]);
  assert.ok(visible(panel).some((line) => line.includes("cancel requested")));

  // Move to the finished job: cancelling it only explains why nothing happened.
  panel.handleInput("\x1b[B");
  panel.handleInput("c");
  await settle();
  assert.deepEqual(calls, [`cancel ${JOBS[0]!.id}`]);
  assert.ok(
    visible(panel).some((line) =>
      line.includes("Only a running or pending job can be cancelled."),
    ),
  );
});

test("f forgets finished jobs and r refreshes the list", async () => {
  const { panel, calls } = setup({ jobs: JOBS }, {}, "jobs");
  panel.handleInput("f");
  await settle();
  assert.deepEqual(calls, ["forget"]);
  assert.ok(
    visible(panel).some((line) => line.includes("Removed 2 finished jobs")),
  );
  panel.handleInput("r");
  await settle();
  assert.deepEqual(calls, ["forget"]);
  assert.ok(visible(panel).some((line) => line.includes("Refreshed.")));
});

test("a failing action is reported in the panel instead of crashing it", async () => {
  const { panel } = setup(
    { connections: CONNECTIONS },
    {
      disconnect: async () => {
        throw new Error("ssh: connection refused");
      },
    },
  );
  panel.handleInput("d");
  await settle();
  assert.ok(
    visible(panel).some((line) => line.includes("ssh: connection refused")),
  );
});

test("q closes the panel, and the initial load fills both tabs", async () => {
  const { calls, results } = setup({ connections: CONNECTIONS });
  const loaded = new RemotePanel(
    theme as never,
    keybindings,
    () => {},
    (result) => results.push(result),
    {
      load: async () => ({ connections: CONNECTIONS, jobs: JOBS }),
      connections: async () => CONNECTIONS,
      jobs: async () => JOBS,
      disconnect: async () => "closed",
      disconnectAll: async () => [],
      prune: async () => [],
      logs: async () => "",
      cancel: async () => "",
      forgetFinished: async () => "",
    },
    { connections: [], jobs: [] },
    { tab: "jobs", load: true },
  );
  await settle();
  assert.deepEqual(calls, []);
  assert.ok(visible(loaded).some((line) => line.includes("train")));

  loaded.handleInput("q");
  assert.deepEqual(results, [undefined]);
});

test("escape closes the panel even while a slow action runs", async () => {
  let release: (() => void) | undefined;
  const { panel, results } = setup(
    { connections: CONNECTIONS },
    {
      disconnect: () =>
        new Promise<string>((resolve) => {
          release = () => resolve("closed");
        }),
    },
  );
  panel.handleInput("d");
  assert.match(visible(panel).join("\n"), /Closing gpu1/);
  panel.handleInput("\x1b");
  assert.deepEqual(results, [undefined]);
  release?.();
});

test("rows beyond the window follow the selection", () => {
  const many: ConnectionRow[] = Array.from({ length: 25 }, (_, index) => ({
    host: `host-${index}`,
    pid: index + 1,
  }));
  const { panel } = setup({ connections: many });
  for (let i = 0; i < 20; i++) panel.handleInput("\x1b[B");
  const lines = visible(panel);
  assert.ok(lines.some((line) => line.startsWith("› host-20")));
  assert.ok(lines.some((line) => /rows \d+-\d+ of 25/.test(line)));
});

test("the frame redraws after a tab switch and after an async load", async () => {
  // The panel's changed() cannot invalidate the frame; the frame notices the new
  // line array and redraws instead of returning its first frame forever.
  const { panel } = setup({ connections: CONNECTIONS, jobs: JOBS });
  const frame = new PanelFrame(panel, theme as never);
  assert.ok(
    frame.render(80).some((line) => line.includes("gpu1")),
    "the first frame shows connections",
  );
  frame.handleInput("\t");
  const onJobs = frame.render(80).filter(Boolean);
  assert.ok(
    onJobs.some((line) => line.includes("train")),
    onJobs.join("\n"),
  );
  // The connection rows are gone; @gpu1 may still appear next to a job.
  assert.ok(!onJobs.some((line) => line.includes("● master")));

  let resolveLoad: ((data: PanelData) => void) | undefined;
  const loading = new RemotePanel(
    theme as never,
    keybindings,
    () => {},
    () => {},
    {
      load: () =>
        new Promise<PanelData>((resolve) => {
          resolveLoad = resolve;
        }),
      connections: async () => [],
      jobs: async () => [],
      disconnect: async () => "",
      disconnectAll: async () => [],
      prune: async () => [],
      logs: async () => "",
      cancel: async () => "",
      forgetFinished: async () => "",
    },
    { connections: [], jobs: [] },
    { tab: "connections", load: true },
  );
  const loadingFrame = new PanelFrame(loading, theme as never);
  assert.ok(
    loadingFrame.render(80).some((line) => line.includes("Loading")),
    "the first frame shows the loading state",
  );
  resolveLoad!({ connections: [{ host: "late-host", pid: 7 }], jobs: [] });
  await settle();
  const loaded = loadingFrame.render(80).filter(Boolean);
  assert.ok(
    loaded.some((line) => line.includes("late-host")),
    loaded.join("\n"),
  );
  assert.ok(!loaded.some((line) => line.includes("Loading")));
});

test("log preview scrolls through fetched lines and closing aborts in-flight actions", async () => {
  const fetched = Array.from({ length: 20 }, (_, i) => `log-line-${i + 1}`);
  let aborted = false;
  const { panel } = setup(
    {
      jobs: [
        ...JOBS,
        {
          id: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff",
          name: "lost",
          host: "gpu3",
          backend: "process",
          state: "unknown",
          label: "UNKNOWN",
          kind: "unknown",
          foreign: false,
        },
      ],
    },
    {
      logs: async (_job, signal) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return fetched.join("\n");
      },
      cancel: async (_job, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    },
    "jobs",
  );
  const jobLines = visible(panel);
  assert.ok(jobLines.some((line) => line.includes("1 unknown")));
  assert.ok(jobLines.some((line) => line.startsWith("› … RUNNING")));

  panel.handleInput("\r");
  await settle();
  assert.ok(visible(panel).some((line) => line.includes("log-line-20")));
  assert.ok(!visible(panel).some((line) => line.includes("log-line-1\b")));
  for (let i = 0; i < 8; i++) panel.handleInput("\x1b[A");
  const scrolled = visible(panel);
  assert.ok(scrolled.some((line) => line.includes("log-line-1")));
  assert.ok(scrolled.some((line) => line.includes("lines 1-12 of 20")));

  panel.handleInput("\x1b");
  panel.handleInput("c");
  panel.handleInput("\x1b");
  assert.equal(aborted, true);
});
