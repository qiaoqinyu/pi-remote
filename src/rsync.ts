import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** `-s` (protect args) needs rsync 3.0. macOS ships openrsync, which reports 2.6.9. */
const MIN_MAJOR = 3;
/** Where a newer rsync usually lives when PATH puts the system one first. */
export const RSYNC_FALLBACKS = [
  "/opt/homebrew/bin/rsync",
  "/usr/local/bin/rsync",
];

/**
 * What rsync does with a file that already exists on the destination.
 * `new_only` keeps partial files out of the final name: a partial file left there
 * would count as existing and never be completed.
 */
export const SYNC_MODES = {
  overwrite: ["--partial"],
  new_only: ["--ignore-existing", "--partial-dir=.pi-remote-partial"],
  checksum: ["--partial", "--checksum"],
} as const;
export type SyncMode = keyof typeof SYNC_MODES;
/** Version from `rsync --version`, or undefined when the binary does not answer. */
function probe(path: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      path,
      ["--version"],
      { timeout: 5000, maxBuffer: 65536 },
      (_error, stdout) => {
        // GNU rsync: "rsync  version 3.2.7  protocol version 31".
        // openrsync: "rsync version 2.6.9 compatible" on its second line.
        const match = /\brsync\s+version\s+(\d+\.\d+(?:\.\d+)?)/.exec(
          String(stdout),
        );
        resolve(match?.[1]);
      },
    );
  });
}

const found = new Map<string, string>();

/**
 * Path of the first rsync that is new enough, searching PATH and then the usual
 * install locations. The name `rsync` alone is not enough: on macOS it resolves to
 * the system binary even after a newer one is installed.
 */
export async function findRsync(
  pathEnv: string = process.env.PATH ?? "",
  fallbacks: string[] = RSYNC_FALLBACKS,
): Promise<string> {
  const key = [pathEnv, ...fallbacks].join("\0");
  const cached = found.get(key);
  if (cached && existsSync(cached)) return cached;
  const candidates = [
    ...pathEnv
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, "rsync")),
    ...fallbacks,
  ].filter((path, index, all) => all.indexOf(path) === index);
  const rejected: string[] = [];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const version = await probe(path);
    if (version && Number(version.split(".")[0]) >= MIN_MAJOR) {
      found.set(key, path);
      return path;
    }
    rejected.push(`${path} (${version ?? "version unknown"})`);
  }
  if (!rejected.length)
    throw new Error("rsync is not installed on this machine");
  throw new Error(
    `remote_sync needs rsync ${MIN_MAJOR}.0 or newer on this machine. Found only: ${rejected.join(", ")}. ` +
      `Install a current rsync (macOS: brew install rsync).`,
  );
}
