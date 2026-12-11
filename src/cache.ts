import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  closeSync,
  mkdirSync,
  openSync,
  writeFileSync,
  writeSync,
  statSync,
  unlinkSync,
  readdirSync,
  linkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const root = () => join(getAgentDir(), "remote-output-cache");
const slots = 64;
const limit = 16 * 1024 * 1024;
/** Preview spills are read once; keeping many only wastes space. */
export const SPILL_KEEP = 32;
const SPILL_LIMIT = limit;
/** Ties on the millisecond clock would make the sort order random within one burst. */
let spillSequence = 0;
// Unique output names never get reused. An exclusive hard link reserves one slot
// across Pi processes; both names point at the same bytes.
export function pruneCache(dir = root()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    const orphan = /^slot-\d+$/.exec(name);
    if (orphan) {
      // A crash between slot creation and the hard link leaves a one-link slot.
      // Only reclaim old ones so a live CacheFile constructor cannot race this.
      const slot = join(dir, name);
      try {
        const st = statSync(slot);
        if (st.nlink === 1 && Date.now() - st.mtimeMs > 3600000)
          unlinkSync(slot);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      continue;
    }
    const match = /^(\d+)-([a-f0-9-]{36})\.log$/.exec(name);
    if (!match) continue;
    const file = join(dir, name),
      slot = join(dir, `slot-${match[1]}`);
    try {
      const st = statSync(file);
      if (Date.now() - st.mtimeMs < 7 * 86400000) continue;
      // Only the process which removes this unique name may release its slot.
      unlinkSync(file);
      if (statSync(slot).ino === st.ino) unlinkSync(slot);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
}

export class CacheFile {
  path?: string;
  private fd?: number;
  private size = 0;
  limited = false;
  constructor(dir = root()) {
    // Pruning walks the directory; only a full slot table needs it, because that is
    // the only case where a crash leftover can stand in the way of a new file.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (this.reserve(dir)) return;
    pruneCache(dir);
    if (!this.reserve(dir)) this.limited = true;
  }

  /** Take the first free slot; false when every slot is held by a live file. */
  private reserve(dir: string): boolean {
    for (let i = 0; i < slots; i++) {
      const slot = join(dir, `slot-${i}`);
      try {
        this.fd = openSync(slot, "wx", 0o600);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw e;
      }
      this.path = join(dir, `${i}-${randomUUID()}.log`);
      try {
        linkSync(slot, this.path);
      } catch (e) {
        closeSync(this.fd);
        this.fd = undefined;
        unlinkSync(slot);
        throw e;
      }
      return true;
    }
    return false;
  }

  write(chunk: Buffer) {
    const count = Math.min(chunk.length, limit - this.size);
    if (this.fd === undefined) return;
    if (count < chunk.length) this.limited = true;
    let offset = 0;
    while (offset < count)
      offset += writeSync(this.fd, chunk, offset, count - offset);
    this.size += count;
  }
  /** Idempotent: a second close must not close an fd number that another file now owns. */
  close() {
    if (this.fd === undefined) return;
    closeSync(this.fd);
    this.fd = undefined;
  }
}

/**
 * Store one preview for the model to read after the tool result was truncated.
 *
 * These are convenience copies, so they get their own bounded directory instead of
 * the streaming slots: a long run of truncated previews must not take the slots that
 * oversized stdout and stderr need.
 */
export function spillFile(text: string, dir = root()): string {
  const store = join(dir, "spill");
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const path = join(
    store,
    `${Date.now()}-${String(spillSequence++).padStart(6, "0")}-${randomUUID()}.log`,
  );
  const bytes = Buffer.from(text);
  const body =
    bytes.length > SPILL_LIMIT
      ? Buffer.concat([
          bytes.subarray(0, SPILL_LIMIT),
          Buffer.from("\n[truncated]\n"),
        ])
      : bytes;
  writeFileSync(path, body, { mode: 0o600, flag: "wx" });
  pruneSpill(store);
  return path;
}

/** Spill a truncated preview and return a readable fallback note if disk writes fail. */
export function spill(text: string, dir = root()): string {
  try {
    return spillFile(text, dir);
  } catch (error) {
    return `not cached (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** Keep the newest spills. The timestamp prefix sorts the names in the order they were written. */
function pruneSpill(store: string): void {
  const names = readdirSync(store)
    .filter((name) => /^\d+-\d{6}-[a-f0-9-]{36}\.log$/.test(name))
    .sort();
  for (const name of names.slice(0, Math.max(0, names.length - SPILL_KEEP))) {
    try {
      unlinkSync(join(store, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
