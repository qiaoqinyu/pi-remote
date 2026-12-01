import assert from "node:assert/strict";
import test from "node:test";
import { jobState } from "../src/jobs.ts";
import { remoteRenderers, type RemoteDetails } from "../src/render.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function render(text: string, details: RemoteDetails, isError = false) {
  const context = {
    args: { host: details.host, command: "true" },
    state: {},
    expanded: true,
    isError,
    durationMs: 1500,
    invalidate() {},
    keyHint: (_id: string, text: string) => text,
  };
  return remoteRenderers
    .renderResult(
      { content: [{ type: "text", text }], details },
      { expanded: true, isPartial: false },
      theme as never,
      context as never,
    )
    .render(120)
    .map((line) => line.trimEnd());
}

test("the remote row shows notes and one status line instead of the model's trailer", () => {
  const lines = render(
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
    "[Command exited while output streams were still open.]",
    "✓ exit 0 · /srv · Took 1.5s",
  ]);
});

test("remote output drops terminal escapes and keeps the latest state of a rewritten line", () => {
  const lines = render(
    "\x1b[31mred\x1b[0m\n10%\r50%\r100%\n[h: exit 1 · 0.1s]",
    {
      host: "h",
      exitCode: 1,
      detached: false,
      status: "exit 1",
      notes: [],
    },
    true,
  );
  assert.deepEqual(lines.filter(Boolean), [
    "red",
    "100%",
    "✗ exit 1 · Took 1.5s",
  ]);
});

test("job status lines are classified by their state word", () => {
  assert.equal(jobState("completed 0 elapsed=3s ended=x"), "completed");
  assert.equal(jobState("failed 2 elapsed=3s ended=x"), "failed");
  assert.equal(jobState("12345 CANCELLED by 1000"), "failed");
  assert.equal(jobState("running elapsed=3s started=x"), "active");
  assert.equal(jobState("12345 PENDING"), "active");
  assert.equal(jobState("unknown: Status request failed"), "unknown");
});
