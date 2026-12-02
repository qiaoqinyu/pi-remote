import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  findRsync,
  parseRsyncStats,
  rsyncVersion,
  supportsInfoProgress,
} from "../src/rsync.ts";

/** What macOS ships as /usr/bin/rsync. */
const OPENRSYNC =
  "openrsync: protocol version 29\nrsync version 2.6.9 compatible";
const MODERN = "rsync  version 3.2.7  protocol version 31";

function fakeRsync(dir: string, banner: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "rsync");
  writeFileSync(path, `#!/bin/sh\ncat <<'EOF'\n${banner}\nEOF\n`, {
    mode: 0o700,
  });
  return path;
}

test("findRsync skips an rsync that is too old and takes the next one in PATH", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rsync-test-"));
  try {
    fakeRsync(join(dir, "old"), OPENRSYNC);
    const modern = fakeRsync(join(dir, "new"), MODERN);
    assert.equal(
      await findRsync(`${join(dir, "old")}:${join(dir, "new")}`, []),
      modern,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findRsync falls back to a known install location outside PATH", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rsync-test-"));
  try {
    fakeRsync(join(dir, "old"), OPENRSYNC);
    const brewed = fakeRsync(join(dir, "brew"), MODERN);
    assert.equal(await findRsync(join(dir, "old"), [brewed]), brewed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findRsync names the rejected binaries when none is new enough", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rsync-test-"));
  try {
    const old = fakeRsync(join(dir, "old"), OPENRSYNC);
    await assert.rejects(
      findRsync(join(dir, "old"), []),
      (error: Error) =>
        error.message.includes(old) &&
        error.message.includes("2.6.9") &&
        /rsync 3\.0 or newer/.test(error.message),
    );
    await assert.rejects(
      findRsync(join(dir, "empty"), []),
      /rsync is not installed on this machine/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the stats block is read as files and bytes, without the thousand separators", () => {
  const text = [
    "Number of files: 15 (reg: 14, dir: 1)",
    "Number of regular files transferred: 1,234",
    "Total file size: 2,048 bytes",
    "Total bytes sent: 1,048,576",
    "Total bytes received: 512",
  ].join("\n");
  assert.deepEqual(parseRsyncStats(text), {
    files: 1234,
    sent: 1048576,
    received: 512,
  });
  // A field the installed rsync did not print stays unknown instead of becoming 0.
  assert.deepEqual(parseRsyncStats("Number of files: 1"), {
    files: undefined,
    sent: undefined,
    received: undefined,
  });
});

test("only rsync 3.1 and newer gets the progress output flag", () => {
  assert.equal(supportsInfoProgress("3.1.0"), true);
  assert.equal(supportsInfoProgress("3.2.7"), true);
  assert.equal(supportsInfoProgress("4.0.0"), true);
  assert.equal(supportsInfoProgress("3.0.9"), false);
  assert.equal(supportsInfoProgress("2.6.9"), false);
  assert.equal(supportsInfoProgress(undefined), false);
});

test("rsyncVersion reports the version of a binary once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rsync-version-"));
  try {
    const path = fakeRsync(join(dir, "bin"), MODERN);
    assert.equal(await rsyncVersion(path), "3.2.7");
    // The probe is cached; replacing the binary does not change the answer.
    writeFileSync(path, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    assert.equal(await rsyncVersion(path), "3.2.7");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
