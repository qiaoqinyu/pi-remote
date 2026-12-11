import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  isFinishedState,
  isTerminalState,
  jobCommand,
} from "../src/job-scripts.ts";
import { saveRecord } from "../src/jobs.ts";

test("detached task records exit code and limits the log query", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-job-test-"));
  const job = {
    id: randomUUID(),
    host: "test",
    name: "example",
    backend: "process" as const,
  };
  const run = (action: "submit" | "logs" | "status") =>
    execFileSync("bash", ["-c", jobCommand(job, action, "seq 150; exit 7")], {
      env: { ...process.env, HOME: dir },
      encoding: "utf8",
    }).trim();
  try {
    run("submit");
    for (let i = 0; i < 30 && !run("status").startsWith("failed"); i++)
      await new Promise((r) => setTimeout(r, 100));
    // The state and exit code stay first, so older parsers keep working.
    assert.match(
      run("status"),
      /^failed 7 elapsed=\d+s ended=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
    );
    const lines = run("logs").split("\n");
    assert.equal(lines[0], "51");
    assert.equal(lines[99], "150");
    assert.match(lines[100], /^\[output\.log: \d+ bytes; next offset \d+\]$/);
    assert.equal(lines.length, 101);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

function withSlurmStubs<T>(
  dir: string,
  run: (run: (action: "status" | "cancel") => string) => T,
): T {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of [
    ["squeue", 'printf "%s" "$*" >"$HOME/squeue.args"\nexit 1'],
    ["sacct", 'printf "%s" "$*" >"$HOME/sacct.args"\nprintf "COMPLETED\\n"'],
    ["scancel", 'printf "%s" "$*" >"$HOME/scancel.args"'],
  ] as const)
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
  return run((action) =>
    execFileSync("bash", ["-c", jobCommand(SLURM_JOB, action)], {
      env: {
        ...process.env,
        HOME: dir,
        PATH: `${bin}:${process.env.PATH}`,
      },
      encoding: "utf8",
    }).trim(),
  );
}

const SLURM_JOB = {
  id: randomUUID(),
  host: "cluster",
  name: "train",
  backend: "slurm" as const,
};

test("slurm status and cancel read the job id and cluster from the record", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slurm-test-"));
  const jobDir = join(
    dir,
    ".local",
    "state",
    "pi-remote",
    "jobs",
    SLURM_JOB.id,
  );
  try {
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, "slurm"), "12345;clusterA\n");
    withSlurmStubs(dir, (run) => {
      assert.equal(run("status"), "12345 COMPLETED");
      assert.match(
        readFileSync(join(dir, "sacct.args"), "utf8"),
        /-M clusterA/,
      );
      assert.equal(run("cancel"), "cancel requested: 12345");
      const scancel = readFileSync(join(dir, "scancel.args"), "utf8");
      assert.match(scancel, /-M clusterA/);
      assert.match(scancel, /12345/);
    });

    // A single-cluster submission records no cluster field.
    writeFileSync(join(jobDir, "slurm"), "12345\n");
    withSlurmStubs(dir, (run) => {
      assert.equal(run("status"), "12345 COMPLETED");
      assert.doesNotMatch(readFileSync(join(dir, "sacct.args"), "utf8"), /-M/);
      assert.doesNotMatch(readFileSync(join(dir, "squeue.args"), "utf8"), /-M/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only confirmed terminal states count as finished", () => {
  for (const state of [
    "completed 0",
    "failed 7",
    "cancelled 0",
    "12345 COMPLETED",
    "12345 FAILED",
    "12345 CANCELLED by 1234",
    "12345 TIMEOUT",
    "12345 OUT_OF_MEMORY",
    "12345 NODE_FAIL",
  ])
    assert.equal(isTerminalState(state), true, state);
  for (const state of [
    "running",
    "12345 RUNNING",
    "12345 PENDING",
    "12345 COMPLETING",
    "12345 SUSPENDED",
    // A preempted job may be requeued, so its record stays.
    "12345 PREEMPTED",
    "12345 REQUEUED",
    "unknown",
    "unknown: Status request failed (255)",
    "unknown: status command exited 1",
    "",
  ])
    assert.equal(isTerminalState(state), false, state);
});

test("slurm submit stores a newline-terminated record that status can read", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slurm-submit-"));
  const jobDir = join(
    dir,
    ".local",
    "state",
    "pi-remote",
    "jobs",
    SLURM_JOB.id,
  );
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  // A real `sbatch --parsable` prints the job id without a trailing newline.
  for (const [name, body] of [
    ["sbatch", 'printf "12345;clusterA"'],
    ["squeue", 'printf "%s" "$*" >"$HOME/squeue.args"\nexit 1'],
    ["sacct", 'printf "%s" "$*" >"$HOME/sacct.args"\nprintf "COMPLETED\\n"'],
    ["scancel", 'printf "%s" "$*" >"$HOME/scancel.args"'],
  ] as const)
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
  const env = { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` };
  const run = (action: "submit" | "status" | "cancel") =>
    execFileSync("bash", ["-c", jobCommand(SLURM_JOB, action, "job.sh")], {
      env,
      encoding: "utf8",
    }).trim();
  try {
    assert.equal(run("submit"), "12345;clusterA");
    // The record must stay readable under `set -e`: `read` fails on a final line without a newline.
    assert.match(readFileSync(join(jobDir, "slurm"), "utf8"), /\n$/);
    assert.equal(run("status"), "12345 COMPLETED");
    assert.equal(run("cancel"), "cancel requested: 12345");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a slurm submit script path expands ~ instead of quoting it", () => {
  const command = jobCommand(SLURM_JOB, "submit", "~/scripts/train.sbatch");
  assert.match(command, /-- "\$HOME"'\/scripts\/train\.sbatch'/);
});

test("a slurm record written without a trailing newline still works", () => {
  // Records from before the writer fix, and hand-edited ones, may lack the newline.
  const dir = mkdtempSync(join(tmpdir(), "pi-slurm-legacy-"));
  const jobDir = join(
    dir,
    ".local",
    "state",
    "pi-remote",
    "jobs",
    SLURM_JOB.id,
  );
  try {
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, "slurm"), "12345;clusterA");
    withSlurmStubs(dir, (run) => {
      assert.equal(run("status"), "12345 COMPLETED");
      assert.equal(run("cancel"), "cancel requested: 12345");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A scratch HOME standing in for the remote host, with the job script run by local bash. */
function processJob(input: string, options?: { log?: string; note?: string }) {
  const home = mkdtempSync(join(tmpdir(), "pi-job-test-"));
  const job = {
    id: randomUUID(),
    host: "test",
    name: "example",
    backend: "process" as const,
  };
  const run = (
    action: "submit" | "logs" | "status" | "cancel" | "wait",
    query?: Parameters<typeof jobCommand>[3],
  ) =>
    execFileSync(
      "bash",
      [
        "-c",
        jobCommand(job, action, input, action === "submit" ? options : query),
      ],
      { env: { ...process.env, HOME: home }, cwd: home, encoding: "utf8" },
    ).trim();
  return {
    job,
    home,
    run,
    dir: join(home, ".local", "state", "pi-remote", "jobs", job.id),
    /** Stop whatever is still running, then remove the scratch HOME. */
    cleanup: async () => {
      try {
        run("cancel");
        run("wait", { timeout: 10 });
      } catch {
        // Nothing was submitted, or it is already over.
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("wait returns as soon as the job ends, with its exit code and run time", async () => {
  const t = processJob("sleep 1; exit 3");
  try {
    t.run("submit");
    const started = Date.now();
    assert.match(
      t.run("wait", { timeout: 30 }),
      /^failed 3 elapsed=\d+s ended=\S+Z$/,
    );
    assert.ok(Date.now() - started < 10_000, "wait did not stop at job end");
  } finally {
    await t.cleanup();
  }
});

test("wait stops at its timeout and reports a job that is still running", async () => {
  const t = processJob("sleep 60");
  try {
    t.run("submit");
    const started = Date.now();
    assert.match(
      t.run("wait", { timeout: 1 }),
      /^running elapsed=\d+s started=\S+Z$/,
    );
    assert.ok(Date.now() - started < 8_000, "wait ignored its timeout");
    assert.match(t.run("status"), /^running elapsed=\d+s started=\S+Z$/);
    t.run("cancel");
    assert.match(t.run("wait", { timeout: 30 }), /^cancelled -?\d+ elapsed=/);
  } finally {
    await t.cleanup();
  }
});

/** The log text without the trailing `[file: N bytes; next offset M]` line. */
function body(logs: string): string[] {
  const lines = logs.split("\n");
  assert.match(lines.at(-1)!, /^\[.*: \d+ bytes; next offset \d+.*\]$/);
  return lines.slice(0, -1);
}

test("logs keeps only lines that match a pattern, up to the requested count", async () => {
  const t = processJob(
    'for i in $(seq 40); do echo "step $i"; if ((i % 10 == 0)); then echo "RuntimeError: boom $i"; fi; done',
  );
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    assert.deepEqual(
      body(t.run("logs", { pattern: "Traceback|RuntimeError" })),
      [
        "RuntimeError: boom 10",
        "RuntimeError: boom 20",
        "RuntimeError: boom 30",
        "RuntimeError: boom 40",
      ],
    );
    assert.deepEqual(
      body(t.run("logs", { pattern: "^RuntimeError", lines: 2 })),
      ["RuntimeError: boom 30", "RuntimeError: boom 40"],
    );
    assert.deepEqual(body(t.run("logs", { lines: 1 })), [
      "RuntimeError: boom 40",
    ]);
    assert.throws(
      () => t.run("logs", { pattern: "(" }),
      /pi-remote: invalid pattern/,
    );
  } finally {
    await t.cleanup();
  }
});

test("logs with an offset returns only complete lines written since that offset", async () => {
  const t = processJob("true");
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    const log = join(t.dir, "output.log");
    writeFileSync(log, "one\ntwo\n");
    assert.match(t.run("logs"), /\[output\.log: 8 bytes; next offset 8\]$/);
    assert.equal(
      t.run("logs", { offset: 8 }),
      "[output.log: 8 bytes; next offset 8]",
    );

    // A line still being written is not returned, so it is never cut in two.
    appendFileSync(log, "three\npart");
    assert.equal(
      t.run("logs", { offset: 8 }),
      "three\n[output.log: 18 bytes; next offset 14]",
    );
    appendFileSync(log, "ial\n");
    assert.equal(
      t.run("logs", { offset: 14 }),
      "partial\n[output.log: 22 bytes; next offset 22]",
    );

    // More new lines than requested: the offset stops after the last one returned.
    assert.equal(
      t.run("logs", { offset: 0, lines: 2 }),
      "one\ntwo\n[output.log: 22 bytes; next offset 8; more available]",
    );
    assert.match(
      t.run("logs", { offset: 99 }),
      /offset 99 is past the end \(22 bytes\).*offset 0/,
    );
  } finally {
    await t.cleanup();
  }
});

test("logs shows the latest state of a progress line that rewrites itself", async () => {
  const t = processJob("true");
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    const log = join(t.dir, "output.log");
    writeFileSync(log, "start\n10%\r20%\r30%");
    assert.deepEqual(body(t.run("logs")), ["start", "30%"]);
    // Incremental reads advance through finished rewrites and report the newest one.
    assert.equal(
      t.run("logs", { offset: 0 }),
      "start\n20%\n[output.log: 17 bytes; next offset 14]",
    );
    appendFileSync(log, "\r100%\n");
    assert.equal(
      t.run("logs", { offset: 14 }),
      "100%\n[output.log: 23 bytes; next offset 23]",
    );
  } finally {
    await t.cleanup();
  }
});

test("logs reads the file a command writes itself when submit names it", async () => {
  const t = processJob("echo from-launcher; echo own-line >own.log", {
    log: "own.log",
  });
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    // Relative paths resolve against the directory the job started in.
    const own = join(realpathSync(t.home), "own.log");
    assert.equal(
      t.run("logs"),
      [
        `==> ${own} <==`,
        "own-line",
        `[${own}: 9 bytes; next offset 9]`,
        "==> output.log <==",
        "from-launcher",
        "[output.log: 14 bytes; next offset 14]",
      ].join("\n"),
    );
    // An offset belongs to one file: the job's main log.
    assert.equal(
      t.run("logs", { offset: 9 }),
      `[${own}: 9 bytes; next offset 9]`,
    );
  } finally {
    await t.cleanup();
  }
});

test("logs fails clearly while a job has written no log yet", async () => {
  const t = processJob("true");
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    rmSync(join(t.dir, "output.log"));
    assert.throws(() => t.run("logs"), /pi-remote: no log file exists yet/);
  } finally {
    await t.cleanup();
  }
});

test("slurm wait returns a finished job at once and honours a short timeout", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-slurm-wait-"));
  const jobDir = join(
    dir,
    ".local",
    "state",
    "pi-remote",
    "jobs",
    SLURM_JOB.id,
  );
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(jobDir, { recursive: true });
  // Job 22222 stays in the queue; any other id has left it and is in the accounting.
  for (const [name, body] of [
    ["squeue", 'case "$*" in *22222*) echo RUNNING ;; *) exit 1 ;; esac'],
    ["sacct", "echo COMPLETED"],
  ] as const)
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
  const wait = (timeout: number) =>
    execFileSync(
      "bash",
      ["-c", jobCommand(SLURM_JOB, "wait", "", { timeout })],
      {
        env: { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf8",
      },
    ).trim();
  try {
    writeFileSync(join(jobDir, "slurm"), "12345\n");
    let started = Date.now();
    assert.equal(wait(60), "12345 COMPLETED");
    assert.ok(Date.now() - started < 5_000, "wait polled a finished job");

    writeFileSync(join(jobDir, "slurm"), "22222\n");
    started = Date.now();
    assert.equal(wait(2), "22222 RUNNING");
    assert.ok(Date.now() - started < 7_000, "wait overran a 2 s timeout");

    // Every terminal state, not a second list written for the loop.
    for (const state of [
      "FAILED",
      "TIMEOUT",
      "OUT_OF_MEMORY",
      "CANCELLED by 1234",
      "NODE_FAIL",
    ]) {
      writeFileSync(join(jobDir, "slurm"), "12345\n");
      writeFileSync(
        join(bin, "sacct"),
        `#!/bin/bash\necho ${JSON.stringify(state)}\n`,
      );
      started = Date.now();
      assert.equal(wait(60), `12345 ${state}`);
      assert.ok(Date.now() - started < 5_000, `wait did not stop on ${state}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("logs reports when the size budget, not the line count, ended the answer", async () => {
  const t = processJob(
    'for i in $(seq 2000); do printf "%0.sx" $(seq 80); echo " line-$i"; done',
  );
  try {
    t.run("submit");
    t.run("wait", { timeout: 60 });
    const answer = t.run("logs", { lines: 2000 });
    const lines = body(answer);
    assert.ok(
      lines.length < 2000,
      "expected the size budget to cut the answer",
    );
    assert.match(answer, /; cut at the size budget after \d+ lines\]$/);
    // A request that the budget can satisfy says nothing about a cut.
    assert.doesNotMatch(t.run("logs", { lines: 5 }), /cut at the size budget/);
  } finally {
    await t.cleanup();
  }
});

test("a wait ends for every state that will not change again, and only those", () => {
  for (const state of [
    "completed 0",
    "failed 7",
    "cancelled 0",
    "12345 COMPLETED",
    "12345 CANCELLED by 1234",
    "12345 TIMEOUT",
    "unknown",
    "unknown: Status request failed (255)",
  ])
    assert.equal(isFinishedState(state), true, state);
  for (const state of [
    "running elapsed=3s started=2026-01-01T00:00:00Z",
    "12345 RUNNING",
    "12345 PENDING",
    "12345 PREEMPTED",
    "",
  ])
    assert.equal(isFinishedState(state), false, state);
});

test("logs finds a pattern older than the tail window instead of reading only that window", async () => {
  const t = processJob("true");
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    // More than one 8 MiB window, with the only match before all of it.
    const filler = "filler line\n".repeat(800_000);
    writeFileSync(join(t.dir, "output.log"), `NEEDLE at the start\n${filler}`);
    const logs = t.run("logs", { pattern: "NEEDLE", lines: 1 });
    assert.deepEqual(body(logs), ["NEEDLE at the start"]);
    assert.doesNotMatch(logs, /searched only/);
  } finally {
    await t.cleanup();
  }
});

test("logs returns the newest matches of a pattern, not the oldest", async () => {
  const t = processJob(
    'for i in $(seq 300); do if ((i % 100 == 0)); then echo "boom $i"; fi; done',
  );
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    assert.deepEqual(body(t.run("logs", { pattern: "boom", lines: 2 })), [
      "boom 200",
      "boom 300",
    ]);
  } finally {
    await t.cleanup();
  }
});

test("a backwards pattern scan advances past a window with no complete line", async () => {
  const t = processJob("true");
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    // The newest 8 MiB window holds one huge line, so its only newline is the last
    // byte. The scan must move to the older window instead of rereading it.
    const filler = "x".repeat(8 * 1024 * 1024 + 10);
    writeFileSync(join(t.dir, "output.log"), `aaa\nNEEDLE\n${filler}\n`);
    const logs = t.run("logs", { pattern: "NEEDLE", lines: 1 });
    assert.deepEqual(body(logs), ["NEEDLE"]);
    assert.doesNotMatch(logs, /searched only/);
  } finally {
    await t.cleanup();
  }
});

test("an incremental read never splits a CRLF into an extra empty line", async () => {
  const t = processJob("true");
  try {
    t.run("submit");
    t.run("wait", { timeout: 30 });
    const log = join(t.dir, "output.log");
    // The first read sees the carriage return before its newline arrives.
    writeFileSync(log, "one\r");
    assert.equal(
      t.run("logs", { offset: 0 }),
      "[output.log: 4 bytes; next offset 0]",
    );
    appendFileSync(log, "\ntwo\r\n");
    assert.deepEqual(body(t.run("logs", { offset: 0 })), ["one", "two"]);
  } finally {
    await t.cleanup();
  }
});

test("saveRecord replaces a record that failed validation and keeps a copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-job-record-"));
  const job = {
    id: randomUUID(),
    host: "test",
    name: "example",
    backend: "process" as const,
  };
  try {
    const record = join(dir, `${job.id}.json`);
    writeFileSync(record, "{not json");
    saveRecord(dir, job);
    assert.equal(JSON.parse(readFileSync(record, "utf8")).id, job.id);
    const kept = readdirSync(dir).filter((name) => name.includes(".invalid-"));
    assert.equal(kept.length, 1);
    assert.equal(readFileSync(join(dir, kept[0]!), "utf8"), "{not json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveRecord is idempotent for a valid existing record and leaves no invalid copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-job-record-ok-"));
  const job = {
    id: randomUUID(),
    host: "test",
    name: "example",
    backend: "process" as const,
  };
  try {
    saveRecord(dir, job);
    saveRecord(dir, job);
    assert.deepEqual(readdirSync(dir), [`${job.id}.json`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
