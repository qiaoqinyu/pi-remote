import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findRsync } from "../src/rsync.ts";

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
