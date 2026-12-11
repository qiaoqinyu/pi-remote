import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  resetCapabilitiesCache,
  setCapabilities,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { jobState } from "../src/job-scripts.ts";
import {
  jobRenderers as jobRowRenderers,
  remoteRenderers,
  syncRenderers,
  type JobDetails,
  type JobRow,
  type RemoteDetails,
  type SyncDetails,
} from "../src/render.ts";

initTheme();

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function context(
  args: Record<string, unknown>,
  options: { expanded?: boolean; isError?: boolean; durationMs?: number } = {},
) {
  return {
    args,
    state: {},
    expanded: options.expanded ?? true,
    isError: options.isError ?? false,
    durationMs: "durationMs" in options ? options.durationMs : 1500,
    invalidate() {},
    keyHint: (_id: string, text: string) => text,
    executionStarted: true,
  };
}

function renderRemote(
  text: string,
  details: RemoteDetails,
  options: { expanded?: boolean; isError?: boolean } = {},
) {
  return remoteRenderers
    .renderResult(
      { content: [{ type: "text", text }], details },
      { expanded: options.expanded ?? true, isPartial: false },
      theme as never,
      context(
        { host: details.host, command: "true" },
        { expanded: options.expanded, isError: options.isError },
      ) as never,
    )
    .render(120)
    .map((line) => line.trimEnd());
}

function renderSync(
  text: string,
  details: SyncDetails,
  args: Record<string, unknown> = {},
  expanded = false,
) {
  return syncRenderers
    .renderResult(
      { content: [{ type: "text", text }], details },
      { expanded, isPartial: false },
      theme as never,
      context(
        { host: "gpu1", direction: "push", ...args },
        { expanded },
      ) as never,
    )
    .render(120)
    .map((line) => line.trimEnd());
}

function renderJob(
  text: string,
  details: JobDetails,
  args: Record<string, unknown> = {},
  options: { expanded?: boolean; isError?: boolean } = {},
) {
  return jobRowRenderers
    .renderResult(
      { content: [{ type: "text", text }], details },
      { expanded: options.expanded ?? false, isPartial: false },
      theme as never,
      context(args, {
        expanded: options.expanded ?? false,
        isError: options.isError,
      }) as never,
    )
    .render(120)
    .map((line) => line.trimEnd());
}

test("the remote row shows notes and one status line instead of the model's trailer", () => {
  const lines = renderRemote(
    "name\nA100\n[Command exited while output streams were still open.]\n[gpu1: exit 0 · 1.5s · cwd /srv]",
    {
      host: "gpu1",
      exitCode: 0,
      cwd: "/srv",
      detached: true,
      status: "exit 0",
      notes: ["[Command exited while output streams were still open.]"],
    },
  );
  assert.deepEqual(lines.filter(Boolean), [
    "name",
    "A100",
    "ℹ Command exited while output streams were still open.",
    "✓ exit 0 · /srv · Took 1.5s",
  ]);
});

test("remote output drops terminal escapes and keeps the latest state of a rewritten line", () => {
  const lines = renderRemote(
    "\x1b[31mred\x1b[0m\n10%\r50%\r100%\n[h: exit 1 · 0.1s]",
    {
      host: "h",
      exitCode: 1,
      detached: false,
      status: "exit 1",
      notes: [],
    },
    { isError: true },
  );
  assert.deepEqual(lines.filter(Boolean), [
    "red",
    "100%",
    "✗ exit 1 · Took 1.5s",
  ]);
});

test("stderr output gets a warning bar and plain stdout keeps no label", () => {
  const lines = renderRemote(
    "out\n[stderr]\nTraceback: boom\n[h: exit 1 · 0.1s]",
    {
      host: "h",
      exitCode: 1,
      detached: false,
      status: "exit 1",
      notes: [],
    },
    { isError: true },
  );
  const visible = lines.filter(Boolean);
  assert.ok(visible.includes("│ Traceback: boom"), visible.join("\n"));
  assert.ok(!visible.includes("[stdout]"), visible.join("\n"));
});

test("a note about cached output becomes a warning icon with a readable path", () => {
  const lines = renderRemote(
    "[Showing last 2 of 5 lines (1.0KB of 5.0KB). Full output: /tmp/pi-remote/out.log]\n[h: exit 0 · 1.5s]",
    {
      host: "h",
      exitCode: 0,
      detached: false,
      status: "exit 0",
      notes: [
        "[Showing last 2 of 5 lines (1.0KB of 5.0KB). Full output: /tmp/pi-remote/out.log]",
      ],
    },
  );
  const note = lines
    .map((line) => stripTerminalSequences(line))
    .find((line) => line.includes("Full output"))!;
  assert.match(note, /^⚠ Showing last 2 of 5 lines/);
  assert.match(note, /\/tmp\/pi-remote\/out\.log/);
});

test("a very long one-line command folds instead of filling the screen", () => {
  const command = `echo ${"word ".repeat(200)}`;
  const lines = remoteRenderers
    .renderCall(
      { host: "h", command },
      theme as never,
      context({}, { expanded: false }) as never,
    )
    .render(80)
    .map((line) => stripTerminalSequences(line).trimEnd());
  assert.ok(
    lines.some((line) => line.includes("to expand")),
    lines.join("\n"),
  );
  // Header, the preview lines and the expand hint; the 13-line command must not all show.
  assert.ok(lines.length <= 8, `${lines.length} lines`);
});

test("the elapsed timer falls back to the render clock when no duration is recorded", () => {
  const ctx = context(
    { host: "h", command: "true" },
    { durationMs: undefined as never },
  );
  (ctx.state as { startedAt?: number }).startedAt = Date.now() - 1500;
  const lines = remoteRenderers
    .renderResult(
      {
        content: [{ type: "text", text: "ok\n[h: exit 0 · 1.5s]" }],
        details: {
          host: "h",
          exitCode: 0,
          detached: false,
          status: "exit 0",
          notes: [],
        },
      },
      { expanded: true, isPartial: false },
      theme as never,
      ctx as never,
    )
    .render(120);
  assert.match(lines.join("\n"), /Took 1\.[0-9]s/);
});

test("job status lines are classified by their state word", () => {
  assert.equal(jobState("completed 0 elapsed=3s ended=x"), "completed");
  assert.equal(jobState("failed 2 elapsed=3s ended=x"), "failed");
  assert.equal(jobState("12345 CANCELLED by 1000"), "failed");
  assert.equal(jobState("running elapsed=3s started=x"), "active");
  assert.equal(jobState("12345 PENDING"), "active");
  assert.equal(jobState("unknown: Status request failed"), "unknown");
});

const ROWS: JobRow[] = [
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

test("an empty job list shows its answer as one muted line", () => {
  const lines = renderJob(
    "No registered jobs.",
    { action: "list", jobs: [] },
    { action: "list" },
  ).filter(Boolean);
  assert.ok(lines.includes("No registered jobs."), lines.join("\n"));
});

test("the job list is an aligned table with a colored summary", () => {
  const lines = renderJob(
    '11111111-2222-3333-4444-555555555555  train  gpu1  slurm  12345 RUNNING\n66666666-7777-8888-9999-aaaaaaaaaaaa  sweep  gpu2  process  completed 0\n[1 finished jobs. remote_job(action="forget", finished=true) removes their local records.]',
    { action: "list", jobs: ROWS, notes: [] },
    { action: "list" },
  );
  const visible = lines.filter(Boolean);
  const train = visible.find((line) => line.includes("train"))!;
  const sweep = visible.find((line) => line.includes("sweep"))!;
  assert.match(
    train,
    /^11111111\s+… RUNNING\s+train\s+@gpu1\s+2026-01-01 12:00$/,
  );
  assert.match(
    sweep,
    /^66666666\s+✓ COMPLETED\s+sweep\s+@gpu2\s+3s\s+# keep the env$/,
  );
  assert.ok(visible.some((line) => line.includes("1 finished")));
  assert.ok(visible.some((line) => line.includes("1 running")));
  // The folded table keeps the short id; expanding shows the whole UUID.
  assert.ok(!visible.some((line) => line.includes(ROWS[0]!.id)));
  const expanded = renderJob(
    "",
    { action: "list", jobs: ROWS },
    { action: "list" },
    { expanded: true },
  );
  assert.ok(expanded.some((line) => line.includes(ROWS[0]!.id)));
});

test("logs show a formatted footer, a highlighted section header and the job name", () => {
  const lines = renderJob(
    [
      "==> own.log <==",
      "step one",
      "step two",
      "[own.log: 2048 bytes; next offset 2048; more available]",
    ].join("\n"),
    { action: "logs", name: "train", host: "gpu1" },
    { action: "logs", pattern: "step" },
  );
  const visible = lines
    .map((line) => stripTerminalSequences(line))
    .filter(Boolean);
  assert.ok(visible.includes('"train" @gpu1'), visible.join("\n"));
  assert.ok(visible.includes("==> own.log <=="), visible.join("\n"));
  assert.ok(
    visible.includes("own.log · 2.0 KiB · next offset 2048; more available"),
    visible.join("\n"),
  );
  assert.ok(visible.some((line) => line.includes("step one")));
});

test("a wait puts its state line first and the continuing hint below it", () => {
  const hint =
    "[Still running after 300s. Call wait again; logs shows progress.]";
  const lines = renderJob(
    `running elapsed=42s started=2026-01-01T00:00:00Z\n${hint}`,
    {
      action: "wait",
      name: "train-v2",
      host: "gpu1",
      state: "active",
      notes: [hint],
    },
    { action: "wait" },
  );
  const visible = lines.filter(Boolean);
  const status = visible.findIndex((line) =>
    line.includes("running elapsed=42s"),
  );
  const note = visible.findIndex((line) =>
    line.includes("Still running after 300s"),
  );
  assert.ok(status !== -1 && note !== -1);
  assert.ok(status < note, "the hint must not sit above the state line");
  assert.match(visible[status]!, /… running elapsed=42s.*"train-v2" @gpu1/);
  assert.ok(visible.some((line) => /Took 1\.5s/.test(line)));
});

test("a blocking job call names the job before the remote answer arrives", () => {
  const ctx = context({ action: "wait" });
  (ctx.state as { startedAt?: number }).startedAt = Date.now() - 2000;
  const partial = jobRowRenderers
    .renderResult(
      {
        content: [{ type: "text", text: "" }],
        details: { action: "wait", name: "train-v2", host: "gpu1" },
      },
      { expanded: false, isPartial: true },
      theme as never,
      ctx as never,
    )
    .render(120)
    .join("\n");
  assert.match(partial, /… waiting for "train-v2" @gpu1 · Elapsed/);
});

test("submit, cancel and forget end with one status line", () => {
  const submit = renderJob(
    "Submitted train-v2: 11111111-2222-3333-4444-555555555555 12345",
    {
      action: "submit",
      name: "train-v2",
      host: "gpu1",
      backend: "slurm",
      jobInfo: "12345",
    },
    { action: "submit" },
  )
    .map((line) => stripTerminalSequences(line))
    .filter(Boolean);
  assert.ok(
    submit.some((line) =>
      /^✓ started "train-v2" @gpu1 · slurm · remote 12345 · Took 1\.5s$/.test(
        line,
      ),
    ),
    submit.join("\n"),
  );

  const cancel = renderJob(
    "cancel requested: 12345",
    {
      action: "cancel",
      name: "train-v2",
      host: "gpu1",
      status: "cancel requested: 12345",
    },
    { action: "cancel" },
  )
    .map((line) => stripTerminalSequences(line))
    .filter(Boolean);
  assert.ok(
    cancel.some((line) => line.startsWith("✓ cancel requested: 12345")),
    cancel.join("\n"),
  );

  const forget = renderJob(
    "No job was confirmed finished. No record was removed.",
    {
      action: "forget",
      removed: 0,
      status: "No job was confirmed finished. No record was removed.",
    },
    { action: "forget" },
  )
    .map((line) => stripTerminalSequences(line))
    .filter(Boolean);
  assert.ok(
    forget.some((line) =>
      line.startsWith(
        "⊘ No job was confirmed finished. No record was removed.",
      ),
    ),
    forget.join("\n"),
  );
});

test("the sync row summarizes stats and hides the verbose block", () => {
  const lines = renderSync(
    "sending incremental file list\n\nNumber of files: 3 (reg: 2, dir: 1)\nNumber of regular files transferred: 2\nTotal bytes sent: 2,048\nTotal bytes received: 512\n[rsync push gpu1: ok]",
    {
      host: "gpu1",
      status: "ok",
      stats: { files: 2, sent: 2048, received: 512, durationMs: 1500 },
    },
  )
    .map((line) => stripTerminalSequences(line))
    .filter(Boolean);
  assert.match(
    lines.at(-1)!,
    /^✓ ok · 2 files · 2\.0 KiB sent .* · Took 1\.5s$/,
  );
  assert.ok(!lines.some((line) => line.includes("Number of files")));
});

test("a dry run shows the changed paths and its count", () => {
  const lines = renderSync(
    ">f+++++++++ a.txt\n>f+++++++++ b.txt\n[rsync push gpu1: dry run; nothing was copied]",
    {
      host: "gpu1",
      status: "dry run; nothing was copied",
      dryRun: true,
      changes: ["a.txt", "b.txt"],
      changed: 2,
      stats: { files: 2, sent: 2048, durationMs: 800 },
    },
  )
    .map((line) => stripTerminalSequences(line))
    .filter(Boolean);
  assert.ok(lines.includes("a.txt"));
  assert.ok(lines.includes("b.txt"));
  assert.match(lines.at(-1)!, /would change/);
});

test("the sync title keeps the route, the flags and an explicit timeout", () => {
  const title = syncRenderers
    .renderCall(
      {
        host: "gpu1",
        direction: "push",
        local: "src/",
        remote: "/d",
        exclude: ["a", "b"],
        mode: "new_only",
        dry_run: true,
        timeout: 30,
      },
      theme as never,
      context({}) as never,
    )
    .render(120)
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(
    title,
    /src\/ → gpu1:\/d \(new_only, dry run, 2 excludes, timeout 30s\)/,
  );
  assert.doesNotMatch(title, /\(push\)/);
});

test("an aborted sync shows the muted stop icon", () => {
  const lines = renderSync(
    "[rsync push gpu1: aborted; partial files kept, retry to resume]",
    {
      host: "gpu1",
      status: "aborted; partial files kept, retry to resume",
      aborted: true,
    },
  )
    .map((line) => stripTerminalSequences(line))
    .filter(Boolean);
  assert.match(
    lines.at(-1)!,
    /^⊘ aborted; partial files kept, retry to resume/,
  );
});

test("a redraw with unchanged output reuses the rendered block", () => {
  const ctx = context({ host: "h", command: "true" }, { expanded: false });
  const result = {
    content: [
      { type: "text" as const, text: "same output\n[h: exit 0 · 1.5s]" },
    ],
    details: {
      host: "h",
      exitCode: 0,
      detached: false,
      status: "exit 0",
      notes: [],
    } satisfies RemoteDetails,
  };
  const draw = () =>
    remoteRenderers
      .renderResult(
        result,
        { expanded: false, isPartial: false },
        theme as never,
        ctx as never,
      )
      .render(120);
  draw();
  const blocks = (ctx.state as { blocks: Map<string, { component: unknown }> })
    .blocks;
  const first = blocks.get("output")!.component;
  draw();
  assert.equal(blocks.get("output")!.component, first);
});

test("a failed job call shows its error instead of a made-up status line", () => {
  for (const action of ["submit", "transfer", "logs"]) {
    const lines = renderJob(
      "Cannot reach gpu1: connection refused",
      { action },
      { action },
      { isError: true },
    )
      .map((line) => stripTerminalSequences(line))
      .filter(Boolean);
    assert.ok(
      lines.includes("Cannot reach gpu1: connection refused"),
      `${action}: ${lines.join("\n")}`,
    );
    assert.ok(!lines.some((line) => line.includes("started job")));
  }
});

test("a pull summarizes received bytes, not the protocol's sent bytes", () => {
  const lines = renderSync("[rsync pull gpu1: ok]", {
    host: "gpu1",
    status: "ok",
    direction: "pull",
    stats: { files: 1, sent: 300, received: 5 * 1024 * 1024, durationMs: 2000 },
  })
    .map((line) => stripTerminalSequences(line))
    .filter(Boolean);
  assert.match(lines.at(-1)!, /1 file · 5\.0 MiB received .* · Took 1\.5s/);
  assert.doesNotMatch(lines.at(-1)!, /sent/);
});

test("only absolute cache paths become file links", () => {
  setCapabilities({ images: null, trueColor: true, hyperlinks: true });
  try {
    const render = (note: string) =>
      renderRemote(`[${note}]\n[h: exit 0 · 1.5s]`, {
        host: "h",
        exitCode: 0,
        detached: false,
        status: "exit 0",
        notes: [`[${note}]`],
      }).join("\n");
    assert.match(
      render("Full output: /tmp/out.log"),
      /file:\/\/\/tmp\/out\.log/,
    );
    const relative = render("Full output: ~/out.log");
    assert.doesNotMatch(relative, /file:\/\/~\//);
    assert.doesNotMatch(relative, /file:\/\//);
  } finally {
    resetCapabilitiesCache();
  }
});

test("expanded sync row does not duplicate cache notes and collapsed row still shows cache paths", () => {
  const cacheNote = "[Output truncated. Full output: /tmp/sync.log]";
  const limitNote =
    "[Output cache limit reached. The copy itself was not stopped; narrow it with exclude if you need the full list.]";
  const text = `a.txt\n${cacheNote}\n${limitNote}\n[rsync push gpu1: ok]`;
  const details = {
    host: "gpu1",
    status: "ok",
    limited: true,
    notes: [cacheNote, limitNote],
  };
  const collapsed = renderSync(text, details, { expanded: false })
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.match(collapsed, /Full output: \/tmp\/sync\.log/);

  const expanded = renderSync(text, details, { expanded: true })
    .map((line) => stripTerminalSequences(line))
    .join("\n");
  assert.equal(expanded.match(/cache limit reached/gi)?.length, 1);
});

test("jobs table aligns notes across varying time column widths", () => {
  const lines = renderJob(
    "ignored",
    {
      action: "list",
      jobs: [
        {
          id: "11111111-2222-3333-4444-555555555555",
          name: "a",
          host: "gpu1",
          backend: "process",
          state: "completed 0 elapsed=5s ended=2026-01-01T00:00:05Z",
          label: "COMPLETED",
          kind: "completed",
          foreign: false,
          note: "first note",
        },
        {
          id: "66666666-7777-8888-9999-aaaaaaaaaaaa",
          name: "b",
          host: "gpu1",
          backend: "slurm",
          state: "12345 RUNNING",
          label: "RUNNING",
          kind: "active",
          foreign: false,
          created: "2026-01-01T12:00:00Z",
          note: "second note",
        },
      ],
    },
    { action: "list" },
  ).map((line) => stripTerminalSequences(line));
  const rowA = lines.find((line) => line.includes("# first note"))!;
  const rowB = lines.find((line) => line.includes("# second note"))!;
  assert.equal(rowA.indexOf("# first note"), rowB.indexOf("# second note"));
});
