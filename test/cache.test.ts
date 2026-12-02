import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CacheFile, pruneCache, SPILL_KEEP, spillFile } from "../src/cache.ts";

test("pruneCache reclaims old crash orphans but preserves fresh slots and live cache files", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cache-prune-test-"));
  try {
    const orphan = join(dir, "slot-63");
    closeSync(openSync(orphan, "wx", 0o600));
    const old = new Date(Date.now() - 2 * 3600000);
    utimesSync(orphan, old, old);
    const fresh = join(dir, "slot-62");
    closeSync(openSync(fresh, "wx", 0o600));
    const cache = new CacheFile(dir);
    cache.write(Buffer.from("output"));
    cache.close();

    pruneCache(dir);
    assert.equal(existsSync(orphan), false);
    assert.equal(existsSync(fresh), true);
    assert.ok(cache.path && existsSync(cache.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("closing a cache file twice is safe", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cache-close-"));
  try {
    const cache = new CacheFile(dir);
    cache.write(Buffer.from("output"));
    cache.close();
    // A second close must not close an fd number that another file may own now.
    cache.close();
    cache.write(Buffer.from("ignored"));
    assert.ok(cache.path);
    assert.equal(readFileSync(cache.path, "utf8"), "output");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spill files use their own bounded directory and never take a streaming slot", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-spill-test-"));
  try {
    // `spill()` runs for every truncated preview; 64 of them must not exhaust the
    // 64 streaming slots, which would drop oversized output for the next week.
    for (let i = 0; i < 80; i++) {
      const path = spillFile(`preview ${i}`, dir);
      assert.match(readFileSync(path, "utf8"), /^preview 79$|^preview \d+$/);
    }
    const streaming = new CacheFile(dir);
    assert.equal(streaming.limited, false);
    assert.ok(streaming.path && existsSync(streaming.path));
    streaming.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spill keeps only the newest files", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-spill-prune-"));
  try {
    const paths = Array.from({ length: SPILL_KEEP + 5 }, (_, i) =>
      spillFile(`payload ${i}`, dir),
    );
    const kept = readdirSync(join(dir, "spill"));
    assert.equal(kept.length, SPILL_KEEP);
    assert.equal(existsSync(paths[0]), false);
    assert.equal(existsSync(paths.at(-1)!), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
