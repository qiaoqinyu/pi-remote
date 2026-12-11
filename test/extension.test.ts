import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { Check } from "typebox/schema";
import { registerRemote } from "../src/extension.ts";
import { resolveSyncPaths } from "../src/sync.ts";

// Output cache slots live under the agent dir. Keep this run's spooled files in a
// directory of their own, so a full real cache cannot make a spool test fail.
const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-cache-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, { recursive: true, force: true }));

interface Tool {
  name: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  outputSchema?: { properties?: Record<string, unknown> };
  annotations?: unknown;
  parameters: { required?: string[] };
  execute: (...args: unknown[]) => Promise<{
    content: Array<{ text: string }>;
    details?: unknown;
    structuredContent?: unknown;
    isError?: boolean;
  }>;
}
interface Command {
  handler: (args: string, ctx: unknown) => Promise<void>;
  getArgumentCompletions: (prefix: string) => Array<{ value: string }> | null;
}
type Entry = { type: string; customType: string; data: unknown };

function setup() {
  // Short prefix on purpose: ssh control sockets live under this directory and macOS
  // caps a socket path at MAX_SOCKET_BYTES (90). The default tmpdir already spends ~50.
  const dir = mkdtempSync(join(tmpdir(), "prt-"));
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Command>();
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const entries: Entry[] = [];
  let branch: Entry[] = entries;
  const pi = {
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: Command) =>
      commands.set(name, command),
    on: (event: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(event, handler),
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ type: "custom", customType, data }),
  };
  registerRemote(pi as never, { controlDir: join(dir, "ctl") });
  const notes: Array<{ message: string; level: string }> = [];
  const statuses: Array<string | undefined> = [];
  const ctx = {
    cwd: dir,
    sessionManager: { getEntries: () => entries, getBranch: () => branch },
    ui: {
      notify: (message: string, level: string) =>
        notes.push({ message, level }),
      setStatus: (_key: string, text?: string) => statuses.push(text),
    },
  };
  return {
    dir,
    tools,
    commands,
    handlers,
    entries,
    notes,
    statuses,
    ctx,
    setBranch: (value: Entry[]) => {
      branch = value;
    },
    cleanup: () => {
      handlers.get("session_shutdown")?.({}, ctx);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** remote_sync probes `rsync --version` before using a binary. */
const RSYNC_VERSION_STUB =
  'if [ "$1" = --version ]; then echo "rsync  version 3.2.7  protocol version 31"; exit 0; fi';

/** An rsync that records its arguments, one per line, and prints a fixed reply. */
function recordingRsync(t: ReturnType<typeof setup>, reply = "sent"): string {
  const bin = join(t.dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "rsync"),
    `#!/bin/bash\n${RSYNC_VERSION_STUB}\nprintf '%s\\n' "$@" >${JSON.stringify(join(t.dir, "rsync.args"))}\necho ${JSON.stringify(reply)}\n`,
    { mode: 0o700 },
  );
  return bin;
}

test("registers remote, remote_sync, remote_job and /remote", () => {
  const t = setup();
  try {
    assert.deepEqual([...t.tools.keys()].sort(), [
      "remote",
      "remote_job",
      "remote_sync",
    ]);
    assert.deepEqual(t.tools.get("remote")!.parameters.required?.sort(), [
      "command",
      "host",
    ]);
    // A tool without a snippet is left out of the system prompt's Available tools.
    for (const name of ["remote", "remote_sync", "remote_job"])
      assert.ok(
        t.tools.get(name)!.promptSnippet,
        `${name} has no promptSnippet`,
      );
    assert.ok(t.commands.has("remote"));
    assert.deepEqual(
      t.commands
        .get("remote")!
        .getArgumentCompletions("dis")!
        .map((c) => c.value),
      ["disconnect", "disconnect all"],
    );
  } finally {
    t.cleanup();
  }
});

test("remote rejects an option-like host alias before spawning ssh", async () => {
  const t = setup();
  try {
    await assert.rejects(
      t.tools
        .get("remote")!
        .execute(
          "id",
          { host: "-oProxyCommand=touch /tmp/x", command: "true" },
          undefined,
          undefined,
          t.ctx,
        ),
      /Invalid SSH host alias/,
    );
  } finally {
    t.cleanup();
  }
});

test("/remote reports an empty control directory and refresh is a no-op", async () => {
  const t = setup();
  try {
    await t.commands.get("remote")!.handler("", t.ctx);
    assert.match(t.notes.at(-1)!.message, /No connections opened by Pi/);
    await t.commands.get("remote")!.handler("refresh", t.ctx);
    assert.match(t.notes.at(-1)!.message, /No stale sockets/);
  } finally {
    t.cleanup();
  }
});

test("/remote disconnect rejects bad aliases, reports missing hosts and removes stale sockets", async () => {
  const t = setup();
  try {
    await t.commands.get("remote")!.handler("disconnect -oFoo", t.ctx);
    assert.equal(t.notes.at(-1)!.level, "error");
    await t.commands.get("remote")!.handler("close all", t.ctx);
    assert.match(t.notes.at(-1)!.message, /Nothing to disconnect/);
    await t.commands.get("remote")!.handler("bogus", t.ctx);
    assert.match(t.notes.at(-1)!.message, /Usage/);

    mkdirSync(join(t.dir, "ctl"), { recursive: true });
    const socket = join(t.dir, "ctl", "renamed-old-host");
    execFileSync("python3", [
      "-c",
      `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(socket)})`,
    ]);
    await t.commands
      .get("remote")!
      .handler("disconnect renamed-old-host", t.ctx);
    assert.match(t.notes.at(-1)!.message, /stale socket removed/);
    assert.equal(existsSync(socket), false);
  } finally {
    t.cleanup();
  }
});

test("session_start and session_tree restore cwd only from the active branch", async () => {
  const t = setup();
  try {
    const old: Entry = {
      type: "custom",
      customType: "remote-cwd",
      data: { host: "h1", cwd: "/data/old" },
    };
    const current: Entry = {
      type: "custom",
      customType: "remote-cwd",
      data: { host: "h1", cwd: "/data/x" },
    };
    t.entries.push(old, current);
    t.setBranch([current]);
    await t.handlers.get("session_start")!({}, t.ctx);
    assert.equal(t.statuses.at(-1), undefined);
    // A leftover socket file makes h1 listable without a live master.
    mkdirSync(join(t.dir, "ctl"), { recursive: true });
    const server = createServer((socket) => socket.destroy()).listen(
      join(t.dir, "ctl", "h1"),
    );
    await once(server, "listening");
    try {
      await t.commands.get("remote")!.handler("list", t.ctx);
      assert.match(
        t.notes.at(-1)!.message,
        /h1 +unknown:[\s\S]*cwd \/data\/x\n/,
      );
      t.setBranch([old]);
      await t.handlers.get("session_tree")!({}, t.ctx);
      await t.commands.get("remote")!.handler("list", t.ctx);
      assert.match(t.notes.at(-1)!.message, /cwd \/data\/old\n/);
      t.setBranch([]);
      await t.handlers.get("session_tree")!({}, t.ctx);
      await t.commands.get("remote")!.handler("list", t.ctx);
      assert.doesNotMatch(t.notes.at(-1)!.message, /cwd \/data\//);
    } finally {
      server.close();
    }
  } finally {
    t.cleanup();
  }
});

test("remote_sync path mapping preserves trailing slash, ~ and remembered cwd", () => {
  assert.deepEqual(
    resolveSyncPaths("h", "src/", "~/a b", "/work", "/remote/base"),
    { local: "/work/src/", remoteSpec: "h:./a b" },
  );
  assert.deepEqual(
    resolveSyncPaths("h", "/tmp/x", "relative/file", "/work", "/remote/base"),
    { local: "/tmp/x", remoteSpec: "h:/remote/base/relative/file" },
  );
  assert.deepEqual(
    resolveSyncPaths("h", ".", "/absolute/file", "/work", "/remote/base"),
    { local: "/work", remoteSpec: "h:/absolute/file" },
  );
});

test("remote_sync maps a remembered root cwd without a double slash", () => {
  assert.deepEqual(resolveSyncPaths("h", ".", "relative/file", "/work", "/"), {
    local: "/work",
    remoteSpec: "h:/relative/file",
  });
  assert.deepEqual(
    resolveSyncPaths("h", ".", "relative/file", "/work", "/remote/base/"),
    { local: "/work", remoteSpec: "h:/remote/base/relative/file" },
  );
});

test("remote_sync spools output larger than any fixed buffer instead of killing rsync", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    // 5 MB is well past the old 4 MB execFile buffer; the copy must still succeed.
    writeFileSync(
      join(bin, "rsync"),
      `#!/bin/sh\n${RSYNC_VERSION_STUB}\nexec python3 -c 'import sys; sys.stdout.write("x" * 5000000)'\n`,
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await t.tools.get("remote_sync")!.execute(
      "id",
      {
        host: "h1",
        direction: "push",
        local: "source",
        remote: "/tmp/dest",
        dry_run: true,
      },
      undefined,
      undefined,
      t.ctx,
    );
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /Full output: \//);
    assert.match(result.content[0].text, /^x{1000}/);
    assert.match(
      result.content[0].text,
      /\[rsync push h1: dry run; nothing was copied\]/,
    );
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_sync bounds returned lines even when Capture already spooled the stream", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "rsync"),
      `#!/bin/sh\n${RSYNC_VERSION_STUB}\nexec python3 -c 'import sys; sys.stdout.write("".join(f">f+++++++++ f{i:04d}\\n" for i in range(5000)))'\n`,
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await t.tools.get("remote_sync")!.execute(
      "id",
      {
        host: "h1",
        direction: "push",
        local: "source",
        remote: "/tmp/dest",
        dry_run: true,
      },
      undefined,
      undefined,
      t.ctx,
    );
    assert.equal(result.isError, undefined);
    const lines = result.content[0].text.split("\n");
    // 2000 preview lines + 1 cache note + 1 status line; never all 5000 lines.
    assert.ok(
      lines.length <= 2005,
      `expected <= 2005 lines, got ${lines.length}`,
    );
    assert.match(result.content[0].text, /Output truncated\. Full output: \//);
    assert.ok(
      t.tools
        .get("remote_sync")!
        .promptGuidelines?.some((g) => g.includes("remote_sync")),
    );
    assert.ok(
      !t.tools
        .get("remote")!
        .promptGuidelines?.some((g) => g.includes("remote_sync")),
    );
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_sync treats rsync exit 24 as a completed copy with vanished files", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "rsync"),
      `#!/bin/sh\n${RSYNC_VERSION_STUB}\necho "file has vanished: /tmp/x"\nexit 24\n`,
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await t.tools
      .get("remote_sync")!
      .execute(
        "id",
        { host: "h1", direction: "push", local: "source", remote: "/tmp/dest" },
        undefined,
        undefined,
        t.ctx,
      );
    assert.equal(result.isError, undefined);
    assert.match(
      result.content[0].text,
      /exit 24: some source files disappeared while the copy ran; the rest was copied/,
    );
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_sync reports its configured timeout and resume behavior", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin);
    const rsync = join(bin, "rsync");
    writeFileSync(rsync, `#!/bin/sh\n${RSYNC_VERSION_STUB}\nexec sleep 5\n`, {
      mode: 0o700,
    });
    process.env.PATH = `${bin}:${oldPath}`;
    const remoteSync = t.tools.get("remote_sync")!;
    const result = await remoteSync.execute(
      "id",
      {
        host: "h1",
        direction: "push",
        local: "source",
        remote: "/tmp/dest",
        timeout: 0.05,
      },
      undefined,
      undefined,
      t.ctx,
    );
    assert.equal(result.isError, true);
    assert.match(
      result.content[0].text,
      /timed out after 0\.05s; partial files kept, retry to resume/,
    );

    // A dry run copies nothing, so there is nothing to resume.
    const dry = await remoteSync.execute(
      "id",
      {
        host: "h1",
        direction: "push",
        local: "source",
        remote: "/tmp/dest",
        timeout: 0.05,
        dry_run: true,
      },
      undefined,
      undefined,
      t.ctx,
    );
    assert.match(
      dry.content[0].text,
      /dry run timed out after 0\.05s; nothing was copied/,
    );
    assert.doesNotMatch(dry.content[0].text, /partial files kept/);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_job list skips corrupt records and forget removes only valid local metadata", async () => {
  const t = setup();
  try {
    const jobsDir = join(t.dir, "remote-jobs");
    mkdirSync(jobsDir, { recursive: true });
    const corrupt = `${randomUUID()}.json`;
    writeFileSync(join(jobsDir, corrupt), "{broken");
    const execute = t.tools.get("remote_job")!.execute;
    const listed = await execute(
      "id",
      { action: "list" },
      undefined,
      undefined,
      t.ctx,
    );
    assert.match(listed.content[0].text, /ignored invalid job record/);

    const id = randomUUID();
    const record = join(jobsDir, `${id}.json`);
    writeFileSync(
      record,
      JSON.stringify({ id, host: "h1", name: "done", backend: "process" }),
    );
    const forgotten = await execute(
      "id",
      { action: "forget", id },
      undefined,
      undefined,
      t.ctx,
    );
    assert.match(forgotten.content[0].text, /Remote work was not cancelled/);
    assert.equal(existsSync(record), false);
    assert.equal(existsSync(join(jobsDir, corrupt)), true);
  } finally {
    t.cleanup();
  }
});

/** Route ssh through a local shell so the wrapper protocol runs end to end. */
async function withLocalSsh<T>(
  t: ReturnType<typeof setup>,
  run: () => Promise<T>,
): Promise<T> {
  const bin = join(t.dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ssh"), '#!/bin/bash\nexec sh -c "${!#}"\n', {
    mode: 0o700,
  });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    return await run();
  } finally {
    process.env.PATH = oldPath;
  }
}

test("remote clears a remembered cwd only when the wrapper reports it missing", async () => {
  const t = setup();
  try {
    const remote = t.tools.get("remote")!;
    const gone = join(t.dir, "gone");
    mkdirSync(gone);
    await withLocalSsh(t, () =>
      remote.execute(
        "id",
        { host: "h1", command: "pwd", cwd: gone },
        undefined,
        undefined,
        t.ctx,
      ),
    );
    rmSync(gone, { recursive: true, force: true });
    const afterMissing = await withLocalSsh(t, () =>
      remote.execute(
        "id",
        { host: "h1", command: "pwd" },
        undefined,
        undefined,
        t.ctx,
      ),
    );
    assert.match(
      afterMissing.content[0].text,
      /remembered cwd was unavailable and has been cleared: .*gone/i,
    );
    assert.deepEqual(
      t.entries.filter((entry) => entry.customType === "remote-cwd").at(-1)
        ?.data,
      { host: "h1", cwd: null },
    );
  } finally {
    t.cleanup();
  }
});

test("remote keeps a remembered cwd when a command resets traps and exits 97", async () => {
  const t = setup();
  try {
    const remote = t.tools.get("remote")!;
    await withLocalSsh(t, () =>
      remote.execute(
        "id",
        { host: "h1", command: "pwd", cwd: "/tmp" },
        undefined,
        undefined,
        t.ctx,
      ),
    );
    const own = await withLocalSsh(t, () =>
      remote.execute(
        "id",
        { host: "h1", command: "trap - EXIT; exit 97" },
        undefined,
        undefined,
        t.ctx,
      ),
    );
    assert.equal(own.isError, true);
    assert.match(own.content[0].text, /exit 97/);
    assert.doesNotMatch(own.content[0].text, /has been cleared/);
    const next = await withLocalSsh(t, () =>
      remote.execute(
        "id",
        { host: "h1", command: "pwd" },
        undefined,
        undefined,
        t.ctx,
      ),
    );
    assert.match(next.content[0].text, /cwd \/tmp/);
  } finally {
    t.cleanup();
  }
});

test("remote_job submit clears a stale remembered cwd and drops the unstarted record", async () => {
  const t = setup();
  try {
    const gone = join(t.dir, "gone-dir");
    mkdirSync(gone);
    await withLocalSsh(t, () =>
      t.tools
        .get("remote")!
        .execute(
          "id",
          { host: "h1", command: "pwd", cwd: gone },
          undefined,
          undefined,
          t.ctx,
        ),
    );
    rmSync(gone, { recursive: true, force: true });
    await assert.rejects(
      withLocalSsh(t, () =>
        t.tools.get("remote_job")!.execute(
          "id",
          {
            action: "submit",
            host: "h1",
            backend: "process",
            name: "never-started",
            input: "echo hi",
          },
          undefined,
          undefined,
          t.ctx,
        ),
      ),
      /remembered working directory[\s\S]*no longer exists and has been cleared[\s\S]*job was not submitted/,
    );
    assert.deepEqual(
      t.entries.filter((entry) => entry.customType === "remote-cwd").at(-1)
        ?.data,
      { host: "h1", cwd: null },
    );
    // A record for a process that never started would point at nothing.
    assert.deepEqual(readdirSync(join(t.dir, "remote-jobs")), []);
  } finally {
    t.cleanup();
  }
});

test("remote_job submit removes its local record when the host never started the job", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "ssh"),
      "#!/bin/bash\nprintf '%s\\n' 'ssh: connect to host h1 port 22: Connection refused' >&2\nexit 255\n",
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    await assert.rejects(
      t.tools.get("remote_job")!.execute(
        "id",
        {
          action: "submit",
          host: "h1",
          backend: "process",
          name: "unreachable",
          input: "echo hi",
        },
        undefined,
        undefined,
        t.ctx,
      ),
      /Could not reach h1[\s\S]*local record was removed/,
    );
    assert.deepEqual(readdirSync(join(t.dir, "remote-jobs")), []);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_sync works with an rsync that rejects modern options", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin);
    // 3.0 has -s but not --info, so the progress flag must not be passed to it.
    writeFileSync(
      join(bin, "rsync"),
      `#!/bin/bash
if [ "$1" = --version ]; then echo "rsync  version 3.0.9  protocol version 30"; exit 0; fi
for arg in "$@"; do
  case $arg in
    --info*|--protect-args*) echo "rsync: $arg: unknown option" >&2; exit 1 ;;
  esac
done
echo "sent"
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await t.tools
      .get("remote_sync")!
      .execute(
        "id",
        { host: "h1", direction: "push", local: "source", remote: "/tmp/dest" },
        undefined,
        undefined,
        t.ctx,
      );
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /sent/);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote and remote_sync reject the same invalid timeouts", async () => {
  const t = setup();
  try {
    for (const timeout of [0, -1, Number.NaN, 3_000_000]) {
      await assert.rejects(
        t.tools
          .get("remote")!
          .execute(
            "id",
            { host: "h1", command: "true", timeout },
            undefined,
            undefined,
            t.ctx,
          ),
        /Invalid timeout/,
        `remote accepted timeout ${timeout}`,
      );
      await assert.rejects(
        t.tools.get("remote_sync")!.execute(
          "id",
          {
            host: "h1",
            direction: "push",
            local: "a",
            remote: "b",
            timeout,
          },
          undefined,
          undefined,
          t.ctx,
        ),
        /Invalid timeout/,
        `remote_sync accepted timeout ${timeout}`,
      );
    }
  } finally {
    t.cleanup();
  }
});

test("remote_sync streams rsync output before the copy ends", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "rsync"),
      `#!/bin/bash
${RSYNC_VERSION_STUB}
echo "sending incremental file list"
sleep 0.3
echo "sent 1 file"
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const previews: string[] = [];
    await t.tools
      .get("remote_sync")!
      .execute(
        "id",
        { host: "h1", direction: "push", local: "src/", remote: "/d" },
        undefined,
        (update: { content: Array<{ text: string }> }) =>
          previews.push(update.content[0].text),
        t.ctx,
      );
    // The first line reached the row before rsync printed the second one.
    assert.ok(
      previews.some((text) => text.includes("sending incremental file list")),
      previews.join("\n"),
    );
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_job list still works when many jobs are registered", async () => {
  const t = setup();
  try {
    const jobsDir = join(t.dir, "remote-jobs");
    mkdirSync(jobsDir, { recursive: true });
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) {
      const id = randomUUID();
      ids.push(id);
      writeFileSync(
        join(jobsDir, `${id}.json`),
        JSON.stringify({ id, host: "h1", name: `job-${i}`, backend: "slurm" }),
      );
    }
    const listed = await withLocalSsh(t, () =>
      t.tools
        .get("remote_job")!
        .execute("id", { action: "list" }, undefined, undefined, t.ctx),
    );
    const text = listed.content[0].text;
    assert.doesNotMatch(text, /exceeds/);
    for (const id of ids) assert.match(text, new RegExp(id));
    // Every job reached the remote side; a batch that overflows the command
    // limit would instead report the encode error once per host.
    const queried = text
      .split("\n")
      .filter((line) => line.endsWith(" unknown"));
    assert.equal(queried.length, 200);
  } finally {
    t.cleanup();
  }
});

test("remote_job list shows the newest registration first", async () => {
  const t = setup();
  try {
    const jobsDir = join(t.dir, "remote-jobs");
    mkdirSync(jobsDir, { recursive: true });
    const older = randomUUID();
    const newer = randomUUID();
    for (const [id, name] of [
      [older, "older"],
      [newer, "newer"],
    ] as const)
      writeFileSync(
        join(jobsDir, `${id}.json`),
        JSON.stringify({ id, host: "h1", name, backend: "slurm" }),
      );
    const past = new Date(Date.now() - 60_000);
    execFileSync("touch", [
      "-m",
      "-d",
      past.toISOString(),
      join(jobsDir, `${older}.json`),
    ]);
    const listed = await withLocalSsh(t, () =>
      t.tools
        .get("remote_job")!
        .execute("id", { action: "list" }, undefined, undefined, t.ctx),
    );
    const order = listed.content[0].text
      .split("\n")
      .map((line) => line.split(/\s+/)[1]);
    assert.deepEqual(order, ["newer", "older"]);
  } finally {
    t.cleanup();
  }
});

test("remote explains a missing ssh binary instead of reporting a spawn error", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = "/nonexistent";
    await assert.rejects(
      t.tools
        .get("remote")!
        .execute(
          "id",
          { host: "h1", command: "true" },
          undefined,
          undefined,
          t.ctx,
        ),
      /ssh is not installed on this machine/,
    );
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote labels only stream switches, never a plain stdout call", async () => {
  const t = setup();
  try {
    const collect = async (command: string) => {
      const previews: string[] = [];
      const details: unknown[] = [];
      await withLocalSsh(t, () =>
        t.tools.get("remote")!.execute(
          "id",
          { host: "h1", command },
          undefined,
          (update: { content: Array<{ text: string }>; details?: unknown }) => {
            previews.push(update.content[0].text);
            details.push(update.details);
          },
          t.ctx,
        ),
      );
      return { text: previews.join("\n"), details };
    };
    // A command that writes only to stdout carries no stream labels at all.
    const plain = await collect("echo one; sleep 0.15; echo two");
    assert.doesNotMatch(plain.text, /\[stdout\]|\[stderr\]/);
    // The row knows where the call runs before the wrapper reports its cwd.
    assert.deepEqual((plain.details[0] as { cwd?: string }).cwd, undefined);

    // Each switch between the two streams is marked, so the style can follow it.
    const mixed = await collect("echo out; echo err >&2; sleep 0.2; echo more");
    assert.match(mixed.text, /\[stderr\]\n/);
    assert.match(mixed.text, /\[stdout\]\n/);
  } finally {
    t.cleanup();
  }
});

test("a remote call with an explicit cwd shows it in the first update", async () => {
  const t = setup();
  try {
    const details: Array<{ cwd?: string }> = [];
    await withLocalSsh(t, () =>
      t.tools
        .get("remote")!
        .execute(
          "id",
          { host: "h1", command: "pwd", cwd: t.dir },
          undefined,
          (update: { details?: { cwd?: string } }) =>
            details.push(update.details ?? {}),
          t.ctx,
        ),
    );
    assert.equal(details[0]?.cwd, t.dir);
  } finally {
    t.cleanup();
  }
});

test("remote throttles preview updates and still shows the final output", async () => {
  const t = setup();
  try {
    const previews: string[] = [];
    const result = await withLocalSsh(t, () =>
      t.tools.get("remote")!.execute(
        "id",
        {
          host: "h1",
          command: "for i in $(seq 200); do echo line-$i; sleep 0.003; done",
        },
        undefined,
        (update: { content: Array<{ text: string }> }) =>
          previews.push(update.content[0].text),
        t.ctx,
      ),
    );
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /line-200/);
    assert.ok(previews.length > 0, "expected at least one preview update");
    assert.ok(
      previews.length < 50,
      `expected throttled updates, got ${previews.length}`,
    );
  } finally {
    t.cleanup();
  }
});

/**
 * A host whose jobs report a mix of states: one finished process job, one
 * process job that vanished without a result, one finished Slurm job and one
 * Slurm job that is still running.
 */
function jobWorld(t: ReturnType<typeof setup>) {
  const bin = join(t.dir, "bin");
  const home = join(t.dir, "home");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(bin, "ssh"), '#!/bin/bash\nexec sh -c "${!#}"\n', {
    mode: 0o700,
  });
  // The batched status call asks for every id at once; answer in its %i %T / -P format.
  writeFileSync(
    join(bin, "squeue"),
    '#!/bin/bash\nprintf "%s\\n" "$*" >>"$HOME/squeue.calls"\ncase "$*" in *22222*) printf "22222 RUNNING\\n" ;; *) exit 1 ;; esac\n',
    { mode: 0o700 },
  );
  writeFileSync(
    join(bin, "sacct"),
    '#!/bin/bash\nprintf "%s\\n" "$*" >>"$HOME/sacct.calls"\ncase "$*" in *12345*) printf "12345|COMPLETED\\n" ;; *) exit 1 ;; esac\n',
    { mode: 0o700 },
  );

  const jobsDir = join(t.dir, "remote-jobs");
  mkdirSync(jobsDir, { recursive: true });
  const ids = {
    processDone: randomUUID(),
    processUnknown: randomUUID(),
    slurmDone: randomUUID(),
    slurmRunning: randomUUID(),
  };
  const records = [
    [ids.processDone, "process-done", "process"],
    [ids.processUnknown, "process-unknown", "process"],
    [ids.slurmDone, "slurm-done", "slurm"],
    [ids.slurmRunning, "slurm-running", "slurm"],
  ] as const;
  for (const [id, name, backend] of records)
    writeFileSync(
      join(jobsDir, `${id}.json`),
      JSON.stringify({ id, host: "h1", name, backend }),
    );

  const remote = (id: string, file: string, content: string) => {
    const jobDir = join(home, ".local", "state", "pi-remote", "jobs", id);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, file), content);
  };
  remote(ids.processDone, "result", "completed 0\n");
  remote(ids.slurmDone, "slurm", "12345\n");
  remote(ids.slurmRunning, "slurm", "22222\n");

  return {
    ids,
    recordPath: (id: string) => join(jobsDir, `${id}.json`),
    /** Run a tool call with the fake host's HOME in place. */
    run: async <T>(fn: () => Promise<T>): Promise<T> => {
      const oldPath = process.env.PATH;
      const oldHome = process.env.HOME;
      process.env.PATH = `${bin}:${oldPath}`;
      process.env.HOME = home;
      try {
        return await fn();
      } finally {
        process.env.PATH = oldPath;
        if (oldHome === undefined) delete process.env.HOME;
        else process.env.HOME = oldHome;
      }
    },
  };
}

test("remote_job marks jobs the remote side confirmed as finished", async () => {
  const t = setup();
  try {
    const world = jobWorld(t);
    const listed = await world.run(() =>
      t.tools
        .get("remote_job")!
        .execute("id", { action: "list" }, undefined, undefined, t.ctx),
    );
    const line = (name: string) =>
      listed.content[0].text
        .split("\n")
        .find((row) => row.includes(` ${name} `))!;
    assert.match(line("process-done"), /completed 0\s+\(finished\)$/);
    assert.match(line("slurm-done"), /12345 COMPLETED\s+\(finished\)$/);
    assert.doesNotMatch(line("process-unknown"), /\(finished\)/);
    assert.doesNotMatch(line("slurm-running"), /\(finished\)/);
    assert.match(
      listed.content[0].text,
      /2 finished jobs.*forget.*finished=true/,
    );
  } finally {
    t.cleanup();
  }
});

test("remote_job wait sends the job name and host while it blocks", async () => {
  const host = fakeHost();
  const t = setup();
  try {
    const submitted = await host.run(() =>
      t.tools.get("remote_job")!.execute(
        "id",
        {
          action: "submit",
          host: "h1",
          backend: "process",
          name: "sleeper",
          input: "sleep 0.4",
        },
        undefined,
        undefined,
        t.ctx,
      ),
    );
    const id = UUID.exec(submitted.content[0].text)![0];
    const details: Array<Record<string, unknown>> = [];
    await host.run(() =>
      t.tools
        .get("remote_job")!
        .execute(
          "id",
          { action: "wait", id },
          undefined,
          (update: { details?: Record<string, unknown> }) =>
            details.push(update.details ?? {}),
          t.ctx,
        ),
    );
    assert.ok(
      details.some(
        (detail) =>
          detail.action === "wait" &&
          detail.name === "sleeper" &&
          detail.host === "h1",
      ),
      `no named wait update: ${JSON.stringify(details)}`,
    );
  } finally {
    t.cleanup();
    host.cleanup();
  }
});

test("a host's job states cost one squeue and one sacct call", async () => {
  const t = setup();
  try {
    const world = jobWorld(t);
    await world.run(() =>
      t.tools
        .get("remote_job")!
        .execute("id", { action: "list" }, undefined, undefined, t.ctx),
    );
    const squeue = readFileSync(join(t.dir, "home", "squeue.calls"), "utf8")
      .trim()
      .split("\n");
    assert.equal(squeue.length, 1);
    // Both ids in the one call, sorted, in squeue's %i %T format.
    assert.match(squeue[0]!, /-h -j 12345,22222 -o %i %T/);
    const sacct = readFileSync(join(t.dir, "home", "sacct.calls"), "utf8")
      .trim()
      .split("\n");
    // Only the id squeue did not know is asked a second time.
    assert.equal(sacct.length, 1);
    assert.match(sacct[0]!, /-Xnj 12345 /);
    assert.doesNotMatch(sacct[0]!, /22222/);
  } finally {
    t.cleanup();
  }
});

test("the batched status reads a running process job from its worker", async () => {
  const host = fakeHost();
  const t = setup();
  try {
    const run = (params: Record<string, unknown>) =>
      host.run(() =>
        t.tools
          .get("remote_job")!
          .execute("id", params, undefined, undefined, t.ctx),
      );
    const submitted = await run({
      action: "submit",
      host: "h1",
      backend: "process",
      name: "slow",
      input: "sleep 5",
    });
    const id = UUID.exec(submitted.content[0].text)![0];
    const listed = await run({ action: "list" });
    assert.match(
      listed.content[0].text,
      new RegExp(
        `${id}  slow  h1  process  running elapsed=\\d+s started=\\S+Z`,
      ),
    );
    const row = (
      listed.details as { jobs: Array<{ id: string; kind: string }> }
    ).jobs.find((job) => job.id === id)!;
    assert.equal(row.kind, "active");
    await run({ action: "cancel", id });
    await run({ action: "wait", id, timeout: 30 });
  } finally {
    t.cleanup();
    host.cleanup();
  }
});

test("remote_job forget finished removes only confirmed terminal records", async () => {
  const t = setup();
  try {
    const world = jobWorld(t);
    const forgotten = await world.run(() =>
      t.tools
        .get("remote_job")!
        .execute(
          "id",
          { action: "forget", finished: true },
          undefined,
          undefined,
          t.ctx,
        ),
    );
    const text = forgotten.content[0].text;
    assert.match(text, /Removed 2 finished jobs/);
    assert.match(text, /2 records kept/);
    assert.match(text, /not cancelled/);
    assert.equal(existsSync(world.recordPath(world.ids.processDone)), false);
    assert.equal(existsSync(world.recordPath(world.ids.slurmDone)), false);
    assert.equal(existsSync(world.recordPath(world.ids.processUnknown)), true);
    assert.equal(existsSync(world.recordPath(world.ids.slurmRunning)), true);
  } finally {
    t.cleanup();
  }
});

test("remote_job forget keeps every record when the host cannot be reached", async () => {
  const t = setup();
  try {
    const world = jobWorld(t);
    writeFileSync(
      join(t.dir, "bin", "ssh"),
      "#!/bin/bash\nprintf 'ssh: connect refused\\n' >&2\nexit 255\n",
      { mode: 0o700 },
    );
    const forgotten = await world.run(() =>
      t.tools
        .get("remote_job")!
        .execute(
          "id",
          { action: "forget", finished: true },
          undefined,
          undefined,
          t.ctx,
        ),
    );
    assert.match(forgotten.content[0].text, /No job was confirmed finished/);
    for (const id of Object.values(world.ids))
      assert.equal(existsSync(world.recordPath(id)), true);
  } finally {
    t.cleanup();
  }
});

test("remote_job forget with host leaves records of other hosts alone", async () => {
  const t = setup();
  try {
    const world = jobWorld(t);
    const other = randomUUID();
    writeFileSync(
      join(t.dir, "remote-jobs", `${other}.json`),
      JSON.stringify({
        id: other,
        host: "h2",
        name: "other-host",
        backend: "process",
      }),
    );
    const otherDir = join(
      t.dir,
      "home",
      ".local",
      "state",
      "pi-remote",
      "jobs",
      other,
    );
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, "result"), "completed 0\n");

    const forgotten = await world.run(() =>
      t.tools
        .get("remote_job")!
        .execute(
          "id",
          { action: "forget", finished: true, host: "h1" },
          undefined,
          undefined,
          t.ctx,
        ),
    );
    assert.match(forgotten.content[0].text, /Removed 2 finished jobs/);
    assert.equal(existsSync(world.recordPath(world.ids.processDone)), false);
    assert.equal(existsSync(world.recordPath(world.ids.slurmDone)), false);
    assert.equal(existsSync(join(t.dir, "remote-jobs", `${other}.json`)), true);
  } finally {
    t.cleanup();
  }
});

test("remote_job forget rejects id together with finished", async () => {
  const t = setup();
  try {
    const world = jobWorld(t);
    await assert.rejects(
      world.run(() =>
        t.tools
          .get("remote_job")!
          .execute(
            "id",
            { action: "forget", id: world.ids.processDone, finished: true },
            undefined,
            undefined,
            t.ctx,
          ),
      ),
      /either id or finished/,
    );
    assert.equal(existsSync(world.recordPath(world.ids.processDone)), true);
  } finally {
    t.cleanup();
  }
});

test("remote_sync passes over an old rsync and uses a newer one later in PATH", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const old = join(t.dir, "old");
    mkdirSync(old);
    // macOS /usr/bin/rsync: reports 2.6.9 and rejects -s.
    writeFileSync(
      join(old, "rsync"),
      '#!/bin/sh\nif [ "$1" = --version ]; then echo "openrsync: protocol version 29"; echo "rsync version 2.6.9 compatible"; exit 0; fi\necho "rsync: invalid option -- s" >&2\nexit 1\n',
      { mode: 0o700 },
    );
    const bin = recordingRsync(t, "sent by the newer rsync");
    process.env.PATH = `${old}:${bin}:${oldPath}`;
    const result = await t.tools
      .get("remote_sync")!
      .execute(
        "id",
        { host: "h1", direction: "pull", local: "dest", remote: "/tmp/src" },
        undefined,
        undefined,
        t.ctx,
      );
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /sent by the newer rsync/);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_sync parses the stats block and a dry run's changed paths for the card", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "rsync"),
      `#!/bin/bash
${RSYNC_VERSION_STUB}
printf '>f+++++++++ a.txt\\n>f+++++++++ b.txt\\n'
cat <<'EOF'
Number of files: 3 (reg: 2, dir: 1)
Number of regular files transferred: 2
Total bytes sent: 2,048
Total bytes received: 512
EOF
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await t.tools.get("remote_sync")!.execute(
      "id",
      {
        host: "h1",
        direction: "push",
        local: "src/",
        remote: "/d",
        dry_run: true,
        exclude: ["*.pyc", "__pycache__"],
      },
      undefined,
      undefined,
      t.ctx,
    );
    const details = result.details as {
      stats?: { files?: number; sent?: number; received?: number };
      changes?: string[];
      changed?: number;
      dryRun?: boolean;
      excludes?: string[];
    };
    assert.equal(details.dryRun, true);
    assert.equal(details.stats?.files, 2);
    assert.equal(details.stats?.sent, 2048);
    assert.equal(details.stats?.received, 512);
    assert.deepEqual(details.changes, ["a.txt", "b.txt"]);
    assert.equal(details.changed, 2);
    assert.deepEqual(details.excludes, ["*.pyc", "__pycache__"]);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("a dry run that exits non-zero says so instead of claiming a timeout", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "rsync"),
      `#!/bin/bash
${RSYNC_VERSION_STUB}
echo "rsync: read errors mapping a.bin"
exit 23
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await t.tools.get("remote_sync")!.execute(
      "id",
      {
        host: "h1",
        direction: "push",
        local: "src/",
        remote: "/d",
        dry_run: true,
      },
      undefined,
      undefined,
      t.ctx,
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /\[rsync push h1: exit 23\]/);
    assert.doesNotMatch(result.content[0].text, /timed out/);
    // A returned failure still carries the fields a codemode script checks.
    const structured = result.structuredContent as Record<string, unknown>;
    assert.equal(structured.exit_code, 23);
    assert.equal(structured.ok, false);
    assert.equal(matchesSchema(t.tools.get("remote_sync")!, structured), true);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("a failed remote call does not report a cwd it never entered", async () => {
  const t = setup();
  try {
    const result = await withLocalSsh(t, () =>
      t.tools
        .get("remote")!
        .execute(
          "id",
          { host: "h1", command: "pwd", cwd: "/nonexistent-pi-remote-final" },
          undefined,
          undefined,
          t.ctx,
        ),
    );
    assert.equal(result.isError, true);
    assert.equal((result.details as { cwd?: string }).cwd, undefined);
  } finally {
    t.cleanup();
  }
});

test("a squeue that prints rows and exits non-zero still reports the active job", async () => {
  const host = fakeHost();
  const t = setup();
  try {
    const id = randomUUID();
    mkdirSync(join(t.dir, "remote-jobs"), { recursive: true });
    writeFileSync(
      join(t.dir, "remote-jobs", `${id}.json`),
      JSON.stringify({ id, host: "h1", name: "mixed", backend: "slurm" }),
    );
    mkdirSync(host.jobDir(id), { recursive: true });
    writeFileSync(join(host.jobDir(id), "slurm"), "12345\n");
    // Some Slurm versions print the rows they know and exit 1 for the rest.
    writeFileSync(
      join(host.bin, "squeue"),
      '#!/bin/bash\nprintf "12345 RUNNING\\n"\nexit 1\n',
      { mode: 0o700 },
    );
    const listed = await jobTool(t, host)({ action: "list" });
    assert.match(listed, /12345 RUNNING/);
  } finally {
    t.cleanup();
    host.cleanup();
  }
});

test("remote_sync adds progress output only for an rsync that supports it", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = recordingRsync(t);
    process.env.PATH = `${bin}:${oldPath}`;
    await t.tools
      .get("remote_sync")!
      .execute(
        "id",
        { host: "h1", direction: "push", local: "src/", remote: "/d" },
        undefined,
        undefined,
        t.ctx,
      );
    const args = readFileSync(join(t.dir, "rsync.args"), "utf8").split("\n");
    assert.ok(args.includes("--info=progress2"));
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_sync dry_run previews without copying, and mode selects what an existing file means", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = `${recordingRsync(t)}:${oldPath}`;
    const sync = async (extra: Record<string, unknown>) => {
      const result = await t.tools.get("remote_sync")!.execute(
        "id",
        {
          host: "h1",
          direction: "push",
          local: "src/",
          remote: "/d",
          ...extra,
        },
        undefined,
        undefined,
        t.ctx,
      );
      return {
        text: result.content[0].text,
        args: readFileSync(join(t.dir, "rsync.args"), "utf8").split("\n"),
      };
    };

    const plain = await sync({});
    assert.ok(plain.args.includes("--partial"));
    for (const option of ["-n", "--ignore-existing", "--checksum"])
      assert.ok(!plain.args.includes(option), `default run passed ${option}`);

    const preview = await sync({ dry_run: true });
    assert.ok(preview.args.includes("-n"));
    assert.ok(preview.args.includes("--itemize-changes"));
    assert.match(preview.text, /dry run; nothing was copied/);

    const newOnly = await sync({ mode: "new_only" });
    assert.ok(newOnly.args.includes("--ignore-existing"));
    // A partial file left under the final name would count as existing and never be completed.
    assert.ok(!newOnly.args.includes("--partial"));
    assert.ok(newOnly.args.some((arg) => arg.startsWith("--partial-dir=")));

    const checksum = await sync({ mode: "checksum" });
    assert.ok(checksum.args.includes("--checksum"));

    await assert.rejects(sync({ mode: "mirror" }), /Invalid mode/);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

/**
 * One remote host reached from any number of Pi installs: `ssh` runs the command
 * in a local shell, with HOME pointing at the host's own directory.
 */
function fakeHost() {
  const root = mkdtempSync(join(tmpdir(), "pi-remote-host-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(join(bin, "ssh"), '#!/bin/bash\nexec sh -c "${!#}"\n', {
    mode: 0o700,
  });
  return {
    root,
    bin,
    home,
    jobDir: (id: string) =>
      join(home, ".local", "state", "pi-remote", "jobs", id),
    run: async <T>(fn: () => Promise<T>): Promise<T> => {
      const oldPath = process.env.PATH;
      const oldHome = process.env.HOME;
      process.env.PATH = `${bin}:${oldPath}`;
      process.env.HOME = home;
      try {
        return await fn();
      } finally {
        process.env.PATH = oldPath;
        if (oldHome === undefined) delete process.env.HOME;
        else process.env.HOME = oldHome;
      }
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Call remote_job on one Pi install and return the text of its result. */
function jobTool(
  t: ReturnType<typeof setup>,
  host: ReturnType<typeof fakeHost>,
) {
  return async (params: Record<string, unknown>): Promise<string> => {
    const result = await host.run(() =>
      t.tools
        .get("remote_job")!
        .execute("id", params, undefined, undefined, t.ctx),
    );
    return result.content[0].text;
  };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

test("a job submitted from one machine can be found and taken over from another", async () => {
  const host = fakeHost();
  const laptop = setup();
  const workstation = setup();
  try {
    const onWorkstation = jobTool(workstation, host);
    const onLaptop = jobTool(laptop, host);
    const submitted = await onWorkstation({
      action: "submit",
      host: "h1",
      backend: "process",
      name: "budget-sweep",
      input: "echo sweeping",
      note: "keep the env on this host until the sweep is reviewed",
    });
    const id = UUID.exec(submitted)![0];
    assert.match(await onWorkstation({ action: "wait", id }), /^completed 0 /);
    // The submitting machine lists what the job is for.
    assert.match(
      await onWorkstation({ action: "list" }),
      /budget-sweep.*completed 0.*# keep the env on this host/,
    );

    // The other machine has no record of it, and says how to reach it.
    assert.equal(await onLaptop({ action: "list" }), "No registered jobs.");
    await assert.rejects(onLaptop({ action: "status", id }), /pass host/i);

    const scanned = await onLaptop({ action: "list", host: "h1" });
    const row = scanned.split("\n").find((line) => line.includes(id))!;
    assert.match(row, /budget-sweep\s+h1\s+process\s+completed 0/);
    assert.match(row, /\(not registered here\)/);
    assert.match(row, /# keep the env on this host/);

    // Naming the host with the id registers the job here; later calls need only the id.
    assert.match(
      await onLaptop({ action: "status", id, host: "h1" }),
      /^completed 0 /,
    );
    assert.match(await onLaptop({ action: "logs", id }), /^sweeping\n/);
    assert.match(await onLaptop({ action: "list" }), /budget-sweep/);
    assert.doesNotMatch(
      await onLaptop({ action: "list", host: "h1" }),
      /not registered here/,
    );
  } finally {
    laptop.cleanup();
    workstation.cleanup();
    host.cleanup();
  }
});

test("a host scan includes jobs that predate recorded metadata, and skips other directories", async () => {
  const host = fakeHost();
  const t = setup();
  try {
    const legacy = randomUUID();
    mkdirSync(host.jobDir(legacy), { recursive: true });
    writeFileSync(join(host.jobDir(legacy), "worker"), "999999\n");
    writeFileSync(join(host.jobDir(legacy), "result"), "failed 127\n");
    mkdirSync(host.jobDir("not-a-job"));
    mkdirSync(host.jobDir(randomUUID()));
    const job = jobTool(t, host);
    const scanned = await job({ action: "list", host: "h1" });
    const rows = scanned.split("\n").filter((line) => UUID.test(line));
    assert.equal(rows.length, 1);
    assert.match(
      rows[0],
      new RegExp(`^${legacy}\\s+\\(unnamed\\)\\s+h1\\s+process\\s+failed 127`),
    );
    await assert.rejects(
      job({ action: "status", id: randomUUID(), host: "h1" }),
      /No job .* on h1/,
    );
  } finally {
    t.cleanup();
    host.cleanup();
  }
});

/**
 * Two hosts: the source runs the job, and `ssh root@10.0.0.27` from it reaches the
 * destination. `hop` selects how that login ends; `rsync` is a stub that records
 * its arguments, because the copy itself is rsync's business.
 */
function transferWorld(rsyncBody: string) {
  const host = fakeHost();
  const hop = join(host.root, "hop");
  writeFileSync(
    join(host.bin, "ssh"),
    `#!/bin/bash
if [[ $1 == -G ]]; then
  printf 'user root\\nhostname 10.0.0.27\\nport 2222\\nproxyjump jump\\nidentityfile ~/.ssh/id_ed25519\\n'
  exit 0
fi
last="\${!#}"
while (($#)); do
  if [[ $1 == root@10.0.0.27 ]]; then
    case $(cat ${JSON.stringify(hop)} 2>/dev/null) in
      hostkey) echo 'Host key verification failed.' >&2; exit 255 ;;
      denied) echo 'root@10.0.0.27: Permission denied (publickey).' >&2; exit 255 ;;
      banner) echo 'Warning: Permanently added the host key to the list of known hosts.' >&2 ;;
    esac
    shift
    exec sh -c "$*"
  fi
  shift
done
exec sh -c "$last"
`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(host.bin, "rsync"),
    `#!/bin/bash
if [[ $1 == --version ]]; then echo 'rsync  version 3.2.3  protocol version 31'; exit 0; fi
printf '%s\\n' "$@" >"$HOME/rsync.args"
${rsyncBody}
`,
    { mode: 0o700 },
  );
  const source = join(host.root, "env");
  const dest = join(host.root, "dest");
  mkdirSync(source);
  mkdirSync(dest);
  writeFileSync(join(source, "a.txt"), "a");
  // The source host owns a key unless a test takes it away.
  const key = join(host.home, ".ssh", "id_ed25519");
  mkdirSync(join(host.home, ".ssh"));
  writeFileSync(key, "key");
  return {
    host,
    source,
    dest,
    setHop: (mode: string) => writeFileSync(hop, mode),
    removeKey: () => rmSync(key),
  };
}

test("transfer copies from one host straight to another as a job with visible progress", async () => {
  // 300 progress updates in a burst, as rsync prints one per small file.
  const world = transferWorld(
    `for i in $(seq 300); do printf '\\r %s  %s%%  1.00MB/s  0:00:01' "$i" "$((i / 3))"; done
printf '\\r 300  100%%  1.00MB/s  0:00:01 (xfr#1, to-chk=0/1)\\n'
echo 'Number of files: 1'`,
  );
  const t = setup();
  try {
    const job = jobTool(t, world.host);
    const submitted = await job({
      action: "transfer",
      host: "h1",
      to: "h2",
      source: `${world.source}/`,
      dest: join(world.dest, "env"),
      exclude: ["__pycache__", "*.pyc"],
      note: "env copy for the batch sweep; keep until reviewed",
    });
    const id = UUID.exec(submitted)![0];
    assert.match(submitted, /destination free: [\d.]+ [KMGT]iB/);
    // `timeout` is not on a plain macOS, which must not make the size unknown.
    assert.match(submitted, /source size: [\d.]+ [KMGT]iB/);
    assert.match(await job({ action: "wait", id }), /^completed 0 /);

    const args = readFileSync(join(world.host.home, "rsync.args"), "utf8")
      .trimEnd()
      .split("\n");
    assert.ok(args.includes("-a"));
    assert.ok(args.includes("--partial"));
    assert.ok(args.includes("--info=progress2"));
    assert.ok(args.includes("--exclude=__pycache__"));
    assert.ok(args.includes("--exclude=*.pyc"));
    // The source host logs in with its own key, directly: no ProxyJump of this machine.
    const shell = args[args.indexOf("-e") + 1];
    // rsync -e execs its first word, so it must be ssh itself, not an assignment.
    assert.match(shell, /^ssh .*BatchMode=yes.* -p 2222$/);
    assert.doesNotMatch(shell, /LC_ALL/);
    assert.doesNotMatch(shell, /jump/);
    assert.deepEqual(args.slice(-2), [
      `${world.source}/`,
      `root@10.0.0.27:${join(world.dest, "env")}`,
    ]);

    const logs = await job({ action: "logs", id });
    assert.match(logs, /300 +100%.*to-chk=0\/1/);
    assert.match(logs, /Number of files: 1/);
    assert.match(logs, /\[transfer\] complete/);
    // The log keeps a few progress states, not one per file.
    const raw = readFileSync(join(world.host.jobDir(id), "output.log"), "utf8");
    assert.ok(raw.split("\r").length < 20, `${raw.split("\r").length} states`);
    assert.match(
      await job({ action: "list" }),
      /# env copy for the batch sweep/,
    );
  } finally {
    t.cleanup();
    world.host.cleanup();
  }
});

test("transfer does not start when the source host cannot log in to the destination, and says why", async () => {
  const world = transferWorld("exit 0");
  const t = setup();
  try {
    const job = jobTool(t, world.host);
    const params = {
      action: "transfer",
      host: "h1",
      to: "h2",
      source: world.source,
      dest: world.dest,
    };
    world.setHop("hostkey");
    await assert.rejects(
      job(params),
      /h1 does not know the host key of root@10\.0\.0\.27[\s\S]*ssh -p 2222 root@10\.0\.0\.27/,
    );
    world.setHop("denied");
    await assert.rejects(job(params), /did not accept the key of h1/);
    world.setHop("ok");
    await assert.rejects(
      job({ ...params, source: join(world.host.root, "missing") }),
      /source path does not exist on h1/,
    );
    await assert.rejects(
      job({ ...params, dest: join(world.dest, "no", "parent", "env") }),
      /directory .*no\/parent does not exist on root@10\.0\.0\.27/,
    );
    // Nothing was started or registered by the refused attempts.
    assert.equal(await job({ action: "list" }), "No registered jobs.");
    assert.equal(existsSync(join(world.host.home, "rsync.args")), false);
    assert.equal(existsSync(world.host.jobDir("")), false);
  } finally {
    t.cleanup();
    world.host.cleanup();
  }
});

test("a failed transfer reports the rsync error, whether the destination still answers, and how to resume", async () => {
  const world = transferWorld(
    `echo 'rsync: write failed on "/data/env/big.bin": No space left on device (28)' >&2
exit 11`,
  );
  const t = setup();
  try {
    const job = jobTool(t, world.host);
    const submitted = await job({
      action: "transfer",
      host: "h1",
      to: "h2",
      source: world.source,
      dest: world.dest,
      mode: "new_only",
    });
    const id = UUID.exec(submitted)![0];
    assert.match(await job({ action: "wait", id }), /^failed 11 /);
    const logs = await job({ action: "logs", id });
    assert.match(logs, /No space left on device/);
    assert.match(logs, /\[transfer\] rsync exit 11: .*disk/);
    assert.match(
      logs,
      /\[transfer\] destination answers now; free space there: /,
    );
    assert.match(logs, /submit the same transfer again to resume/);
    const args = readFileSync(join(world.host.home, "rsync.args"), "utf8");
    assert.match(args, /^--ignore-existing$/m);
  } finally {
    t.cleanup();
    world.host.cleanup();
  }
});

test("transfer says at once when the source host has no key to log in with", async () => {
  const world = transferWorld("exit 0");
  const t = setup();
  try {
    const job = jobTool(t, world.host);
    const params = {
      action: "transfer",
      host: "h1",
      to: "h2",
      source: world.source,
      dest: world.dest,
    };
    world.removeKey();
    // Accepting the host key alone would only lead to the next refusal.
    world.setHop("hostkey");
    await assert.rejects(
      job(params),
      /does not know the host key of root@10\.0\.0\.27[\s\S]*h1 also has no private key/,
    );
    world.setHop("denied");
    await assert.rejects(
      job(params),
      /h1 has no private key[\s\S]*ssh-keygen[\s\S]*authorized_keys of root/,
    );
  } finally {
    t.cleanup();
    world.host.cleanup();
  }
});

test("a transfer whose source files vanish ends as a completed job", async () => {
  const world = transferWorld("echo 'file has vanished: /tmp/x' >&2\nexit 24");
  const t = setup();
  try {
    const job = jobTool(t, world.host);
    const submitted = await job({
      action: "transfer",
      host: "h1",
      to: "h2",
      source: world.source,
      dest: world.dest,
    });
    const id = UUID.exec(submitted)![0];
    assert.match(await job({ action: "wait", id }), /^completed 0 /);
    assert.match(
      await job({ action: "logs", id }),
      /\[transfer\] complete; rsync exit 24: some source files disappeared/,
    );
  } finally {
    t.cleanup();
    world.host.cleanup();
  }
});

test("transfer accepts a user@IPv6 destination that is not a socket alias", async () => {
  const world = transferWorld("exit 0");
  const t = setup();
  try {
    const job = jobTool(t, world.host);
    const submitted = await job({
      action: "transfer",
      host: "h1",
      to: "root@2001:db8::1",
      source: world.source,
      dest: world.dest,
    });
    assert.match(submitted, /^Submitted transfer to root@2001:db8::1: /);
    await assert.rejects(
      job({
        action: "transfer",
        host: "h1",
        to: "root@2001:db8::1 -oProxyCommand=x",
        source: world.source,
        dest: world.dest,
      }),
      /Invalid transfer destination/,
    );
  } finally {
    t.cleanup();
    world.host.cleanup();
  }
});

test("a banner on stderr does not break the free-space reading after a failed transfer", async () => {
  const world = transferWorld(
    "echo 'rsync: [sender] read errors mapping a.bin' >&2\nexit 23",
  );
  const t = setup();
  try {
    const job = jobTool(t, world.host);
    world.setHop("banner");
    const submitted = await job({
      action: "transfer",
      host: "h1",
      to: "h2",
      source: world.source,
      dest: world.dest,
    });
    const id = UUID.exec(submitted)![0];
    assert.match(await job({ action: "wait", id }), /^failed 23 /);
    const logs = await job({ action: "logs", id });
    assert.doesNotMatch(logs, /syntax error|operand expected/);
    assert.match(
      logs,
      /\[transfer\] destination answers now; free space there: \d+ MiB/,
    );
  } finally {
    t.cleanup();
    world.host.cleanup();
  }
});

/** The output schema a tool declared must accept its own structuredContent. */
function matchesSchema(tool: Tool, structured: unknown): boolean {
  return Check(tool.outputSchema as never, structured);
}

test("remote returns structuredContent that matches its outputSchema", async () => {
  const t = setup();
  try {
    const result = await withLocalSsh(t, () =>
      t.tools
        .get("remote")!
        .execute(
          "id",
          { host: "h1", command: "echo hi" },
          undefined,
          undefined,
          t.ctx,
        ),
    );
    const structured = result.structuredContent as Record<string, unknown>;
    assert.equal(structured.host, "h1");
    assert.equal(structured.stdout, "hi\n");
    assert.equal(structured.exit_code, 0);
    assert.equal(structured.timed_out, false);
    assert.equal(structured.detached, false);
    assert.equal(typeof structured.cwd, "string");
    const tool = t.tools.get("remote")!;
    assert.equal(matchesSchema(tool, structured), true);
    assert.deepEqual(tool.annotations, {
      openWorldHint: true,
      destructiveHint: true,
    });
  } finally {
    t.cleanup();
  }
});

test("a failed remote call still carries structuredContent", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "ssh"),
      "#!/bin/bash\nprintf '%s\\n' 'ssh: connect to host h1: Connection refused' >&2\nexit 255\n",
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await t.tools
      .get("remote")!
      .execute(
        "id",
        { host: "h1", command: "true" },
        undefined,
        undefined,
        t.ctx,
      );
    assert.equal(result.isError, true);
    const structured = result.structuredContent as Record<string, unknown>;
    assert.equal(structured.connect_failed, true);
    assert.equal(structured.exit_code, 255);
    assert.equal(matchesSchema(t.tools.get("remote")!, structured), true);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_sync returns structuredContent with the stats and changed files", async () => {
  const t = setup();
  const oldPath = process.env.PATH;
  try {
    const bin = join(t.dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "rsync"),
      `#!/bin/bash
${RSYNC_VERSION_STUB}
printf '>f+++++++++ a.txt\\n>f+++++++++ b.txt\\n'
cat <<'EOF'
Number of files: 3 (reg: 2, dir: 1)
Number of regular files transferred: 2
Total bytes sent: 2,048
Total bytes received: 512
EOF
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${bin}:${oldPath}`;
    const result = await t.tools.get("remote_sync")!.execute(
      "id",
      {
        host: "h1",
        direction: "pull",
        local: "dest/",
        remote: "/src",
        dry_run: true,
      },
      undefined,
      undefined,
      t.ctx,
    );
    const structured = result.structuredContent as Record<string, unknown>;
    assert.equal(structured.host, "h1");
    assert.equal(structured.direction, "pull");
    assert.equal(structured.ok, true);
    assert.equal(structured.dry_run, true);
    assert.equal(structured.files, 2);
    assert.equal(structured.sent_bytes, 2048);
    assert.equal(structured.received_bytes, 512);
    assert.deepEqual(structured.changed_files, ["a.txt", "b.txt"]);
    const tool = t.tools.get("remote_sync")!;
    assert.equal(matchesSchema(tool, structured), true);
    const declared = new Set(Object.keys(tool.outputSchema?.properties ?? {}));
    for (const key of Object.keys(structured))
      assert.ok(declared.has(key), `undeclared structuredContent key: ${key}`);
  } finally {
    process.env.PATH = oldPath;
    t.cleanup();
  }
});

test("remote_job returns structuredContent for every action", async () => {
  const host = fakeHost();
  const t = setup();
  try {
    const run = (params: Record<string, unknown>) =>
      host.run(() =>
        t.tools
          .get("remote_job")!
          .execute("id", params, undefined, undefined, t.ctx),
      );
    const tool = t.tools.get("remote_job")!;
    const check = (result: { structuredContent?: unknown }, action: string) => {
      const structured = result.structuredContent as Record<string, unknown>;
      assert.equal(structured.action, action);
      assert.equal(structured.ok, true);
      assert.equal(matchesSchema(tool, structured), true);
      return structured;
    };

    const submitted = await run({
      action: "submit",
      host: "h1",
      backend: "process",
      name: "structured",
      input: "echo done",
    });
    const id = UUID.exec(submitted.content[0].text)![0];
    const submittedRow = check(submitted, "submit");
    assert.equal(submittedRow.id, id);
    assert.equal(submittedRow.host, "h1");

    const waited = check(
      await run({ action: "wait", id, timeout: 30 }),
      "wait",
    );
    assert.equal(waited.finished, true);
    assert.match(waited.state as string, /^completed 0/);

    const logs = check(await run({ action: "logs", id }), "logs");
    assert.match(logs.output as string, /done/);
    assert.equal(typeof logs.next_offset, "number");

    const listed = check(await run({ action: "list" }), "list");
    const rows = listed.jobs as Array<Record<string, unknown>>;
    assert.equal(rows[0]!.id, id);
    assert.equal(rows[0]!.finished, true);
    assert.equal(rows[0]!.registered_here, true);

    const forgotten = check(await run({ action: "forget", id }), "forget");
    assert.equal(forgotten.removed, 1);
  } finally {
    t.cleanup();
    host.cleanup();
  }
});

test("/remote opens a themed overlay panel in TUI mode", async () => {
  const t = setup();
  try {
    const open = async (verb: string) => {
      let options: { overlay?: boolean } | undefined;
      let rendered: string[] = [];
      const ctx = {
        ...t.ctx,
        mode: "tui",
        ui: {
          ...t.ctx.ui,
          custom: (
            factory: (...args: unknown[]) => {
              render(width: number): string[];
              handleInput(data: string): void;
            },
            settings: { overlay?: boolean },
          ) =>
            new Promise<undefined>((resolve) => {
              options = settings;
              const component = factory(
                { requestRender() {} },
                {
                  fg: (_color: string, text: string) => text,
                  bg: (_color: string, text: string) => text,
                  bold: (text: string) => text,
                },
                new KeybindingsManager(TUI_KEYBINDINGS),
                () => resolve(undefined),
              );
              // The panel loads its lists before it accepts keys.
              setTimeout(() => {
                rendered = component
                  .render(90)
                  .map((line) => line.trimEnd())
                  .filter(Boolean);
                component.handleInput("q");
              }, 30);
            }),
        },
      };
      await t.commands.get("remote")!.handler(verb, ctx);
      return { options, rendered };
    };

    const jobs = await open("jobs");
    assert.equal(jobs.options?.overlay, true);
    // The frame adds a border, so the tabs sit on an inner line.
    assert.ok(
      jobs.rendered.some(
        (line) => line.includes("Connections") && line.includes("Jobs"),
      ),
      jobs.rendered.join("\n"),
    );
    const connections = await open("list");
    assert.ok(
      connections.rendered.some((line) => line.includes("No connections")),
      connections.rendered.join("\n"),
    );
  } finally {
    t.cleanup();
  }
});

test("/remote completion offers all and the active aliases after extra spaces", () => {
  const t = setup();
  try {
    mkdirSync(join(t.dir, "ctl"), { recursive: true });
    execFileSync("python3", [
      "-c",
      `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(join(t.dir, "ctl", "gpu1"))})`,
    ]);
    const values = (prefix: string) =>
      t.commands
        .get("remote")!
        .getArgumentCompletions(prefix)
        ?.map((completion) => completion.value) ?? [];
    assert.deepEqual(values("disconnect "), [
      "disconnect all",
      "disconnect gpu1",
    ]);
    // Extra spaces must still offer the targets.
    assert.deepEqual(values("disconnect   "), [
      "disconnect all",
      "disconnect gpu1",
    ]);
    assert.deepEqual(values("close a"), ["close all"]);
    // Typing the verb alone still offers the verbs.
    assert.deepEqual(values("dis"), ["disconnect", "disconnect all"]);
  } finally {
    t.cleanup();
  }
});
