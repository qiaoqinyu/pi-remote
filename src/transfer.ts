import { execFile } from "node:child_process";
import { SYNC_MODES, type SyncMode } from "./rsync.ts";
import { remotePath, shQuote } from "./script.ts";

/** Where the source host connects, taken from this machine's SSH config. */
export interface Destination {
  user: string;
  hostname: string;
  port: number;
}

/**
 * A destination may be an SSH config alias, `user@host`, or a raw address with a
 * port. It is not a local socket file name, so the alias rules (a 64-byte limit,
 * no `:`) do not apply. Whitespace, control characters and a leading `-` would
 * still break the hop command or be read as an option; `ssh -G` validates the rest.
 */
export function checkDestination(to: string): string {
  if (
    !to ||
    to.startsWith("-") ||
    /[\s\x00-\x1f\x7f]/u.test(to) ||
    to.length > 1024
  ) {
    throw new Error(`Invalid transfer destination: ${JSON.stringify(to)}`);
  }
  return to;
}

export interface TransferPlan {
  /** Alias of the source host, for messages only. */
  host: string;
  /** Path on the source host. A trailing slash copies the contents, as in rsync. */
  source: string;
  /** Path on the destination host. */
  dest: string;
  target: Destination;
  exclude: string[];
  mode: SyncMode;
}

/**
 * Resolve an alias (or `user@address`) with this machine's SSH config.
 * Only the address, user and port are used: the source host connects directly and
 * with its own key, so a ProxyJump or IdentityFile configured here does not apply.
 */
export function resolveDestination(alias: string): Promise<Destination> {
  return new Promise((resolve, reject) => {
    execFile(
      "ssh",
      ["-G", "--", alias],
      { timeout: 5000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              (error as NodeJS.ErrnoException).code === "ENOENT"
                ? "ssh is not installed on this machine"
                : `Could not resolve ${alias} with ssh -G: ${String(stderr).trim() || error.message}`,
            ),
          );
          return;
        }
        const option = (name: string) =>
          new RegExp(`^${name} (.+)$`, "m").exec(String(stdout))?.[1].trim();
        const user = option("user");
        const hostname = option("hostname");
        const port = Number(option("port") ?? 22);
        // Both travel inside rsync's `-e` string and host spec, which split on whitespace and `:`.
        if (
          !user ||
          !hostname ||
          !/^[\w.-]+$/.test(user) ||
          !/^[\w.:-]+$/.test(hostname) ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65535
        ) {
          reject(
            new Error(`ssh -G ${alias} gave no usable user, hostname or port`),
          );
          return;
        }
        resolve({ user, hostname, port });
      },
    );
  });
}

function login(target: Destination): string {
  return `${target.user}@${target.hostname}`;
}

/**
 * The ssh command the source host uses for the destination; never asks a question.
 * rsync splits `-e` on whitespace and execs the first word, so this must start with
 * the program itself. The enclosing script exports LC_ALL for the locale.
 */
function hop(target: Destination): string {
  return `ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -p ${target.port}`;
}

/** With `-s`, rsync sends the path verbatim and the remote side starts in $HOME. */
function destPath(dest: string): string {
  if (dest === "~") return ".";
  return dest.startsWith("~/") ? `.${dest.slice(1)}` : dest;
}

/** Prints the free space, in KB, of the file system that will hold `path`. */
function freeSpaceProbe(path: string): string {
  return `p=${shQuote(path)}; while ! test -e "$p"; do n=$(dirname -- "$p"); if test "$n" = "$p"; then break; fi; p=$n; done; df -Pk -- "$p" | awk 'NR==2 {print $4}'`;
}

/**
 * Runs on the source host before anything is started. It fails with the reason
 * when the copy cannot work, and otherwise prints `FREE_KB` and, when it could be
 * measured quickly, `SIZE_KB`.
 */
export function preflightCommand(plan: TransferPlan): string {
  const target = login(plan.target);
  const there = `${hop(plan.target)} ${shQuote(target)}`;
  const dest = destPath(plan.dest);
  // rsync creates the last directory of the destination path, and no more than that.
  const probe = `command -v rsync >/dev/null 2>&1 || echo NO_RSYNC; parent=$(dirname -- ${shQuote(dest)}); test -d "$parent" || echo "NO_PARENT $parent"; ${freeSpaceProbe(dest)}`;
  return `set -uo pipefail
# The error branches below match ssh and rsync text, so keep the locale fixed.
export LC_ALL=C
host=${shQuote(plan.host)}
target=${shQuote(target)}
src=${remotePath(plan.source)}
fail() { printf 'pi-remote: %s\\n' "$1" >&2; exit 1; }
test -e "$src" || fail "source path does not exist on $host: $src"
command -v rsync >/dev/null 2>&1 || fail "rsync is not installed on $host"
read -r major minor < <(rsync --version | sed -n '1s/.*version \\([0-9]*\\)\\.\\([0-9]*\\).*/\\1 \\2/p')
if ! ((\${major:-0} > 3 || (\${major:-0} == 3 && \${minor:-0} >= 1))); then
  fail "rsync on $host is \${major:-?}.\${minor:-?}; transfer needs 3.1 or newer"
fi
# True only when ssh named its identity files and none exists, and no agent offers a key.
# An ssh that cannot list them gives no evidence, so nothing is claimed.
no_key() {
  local name path seen=0
  while read -r name path; do
    [[ $name == identityfile ]] || continue
    seen=1
    case $path in "~/"*) path=$HOME/\${path#"~/"} ;; esac
    if test -r "$path"; then return 1; fi
  done < <(ssh -G -p ${plan.target.port} "$target" 2>/dev/null)
  ((seen)) || return 1
  if [[ -n \${SSH_AUTH_SOCK:-} ]] && ssh-add -l >/dev/null 2>&1; then return 1; fi
  return 0
}
add_key="Create one on $host with ssh-keygen, then add its public key to the authorized_keys of ${plan.target.user} on the destination."
if out=$(${there} ${shQuote(probe)} 2>&1); then :; else
  case $out in
    *"Host key verification failed"*)
      more=''
      if no_key; then more=" $host also has no private key, so the login will be refused after that. $add_key"; fi
      fail "$host does not know the host key of $target, so it cannot log in without a prompt. On $host, run: ssh -p ${plan.target.port} $target   Check the fingerprint, accept it, then submit the transfer again.$more" ;;
    *"Permission denied"*)
      if no_key; then fail "$host has no private key, so $target refused the login. $add_key ($out)"; fi
      fail "$target did not accept the key of $host. Add a public key of $host to the authorized_keys of ${plan.target.user} on the destination. ($out)" ;;
    *"timed out"*|*"refused"*|*"No route"*|*"unreachable"*|*"not resolve"*|*"not known"*)
      fail "$host cannot reach ${plan.target.hostname} port ${plan.target.port}: $out" ;;
    *) fail "login from $host to $target failed: $out" ;;
  esac
fi
case $out in *NO_RSYNC*) fail "rsync is not installed on $target" ;; esac
missing=$(printf '%s\n' "$out" | sed -n 's/^NO_PARENT //p')
if [[ -n $missing ]]; then
  fail "directory $missing does not exist on $target; create it first, because rsync creates only the last directory of the destination path"
fi
free=\${out##*$'\\n'}
if [[ $free =~ ^[0-9]+$ ]]; then echo "FREE_KB $free"; fi
# Counting a large tree must not hold up the submission, and a plain macOS has no
# timeout command: run du in the background and stop waiting after 20 s.
if size_file=$(mktemp 2>/dev/null); then
  du -sk -- "$src" >"$size_file" 2>/dev/null & du_pid=$!
  ( sleep 20; kill -TERM "$du_pid" 2>/dev/null ) >/dev/null 2>&1 & watch_pid=$!
  wait "$du_pid" 2>/dev/null
  kill -TERM "$watch_pid" 2>/dev/null
  read -r size _ <"$size_file" || true
  rm -f -- "$size_file"
  if [[ \${size:-} =~ ^[0-9]+$ ]]; then echo "SIZE_KB $size"; fi
fi
`;
}

/** rsync prints one progress state per file; a log needs one every few seconds. */
const THROTTLE = String.raw`import sys, time
src, out = sys.stdin.buffer, sys.stdout.buffer
held, last, rest = None, 0.0, b''
def emit(data):
    out.write(data)
    out.flush()
while True:
    chunk = src.read1(65536)
    if not chunk:
        break
    rest += chunk
    while True:
        cut = min((i for i in (rest.find(b'\r'), rest.find(b'\n')) if i >= 0), default=-1)
        if cut < 0:
            break
        piece, sep, rest = rest[:cut], rest[cut:cut + 1], rest[cut + 1:]
        if sep == b'\n':
            # A complete line. An empty one only ends the progress line before it.
            emit((held if held is not None and not piece.strip() else piece) + b'\n')
            held = None
        elif piece.strip():
            held = piece
            if time.monotonic() - last >= 2:
                emit(held + b'\r')
                held, last = None, time.monotonic()
emit((held or b'') + rest)`;

/** What an rsync exit code says about which side failed. */
const EXIT_REASONS = `case $rc in
  3) why="a source or destination path could not be used" ;;
  10|12|30|35|255) why="the connection to the destination broke, or the rsync on the destination stopped. A full disk there can end the stream this way" ;;
  11) why="a file or directory could not be read or written; the rsync line above gives the cause. A full disk on the destination ends here" ;;
  20) why="rsync was stopped by a signal" ;;
  23) why="some files were not transferred; the lines above name them" ;;
  24) why="some source files disappeared while the copy ran" ;;
  *) why="see the rsync messages above" ;;
esac`;

/**
 * The job that runs on the source host. rsync gives resumption (`--partial`), exclude
 * rules and an exit code for each kind of failure, which a `tar | ssh` pipe does not.
 */
export function transferCommand(plan: TransferPlan): string {
  const target = login(plan.target);
  const address = plan.target.hostname.includes(":")
    ? `[${plan.target.hostname}]`
    : plan.target.hostname;
  const dest = destPath(plan.dest);
  const args = [
    "-a",
    ...SYNC_MODES[plan.mode],
    // Totals are known before the first file, so the percentage means the whole copy.
    "--no-inc-recursive",
    "--info=progress2",
    "--stats",
    "-s",
    "-e",
    shQuote(hop(plan.target)),
    ...plan.exclude.map((pattern) => shQuote(`--exclude=${pattern}`)),
    "--",
    '"$src"',
    shQuote(`${plan.target.user}@${address}:${dest}`),
  ];
  return `set -uo pipefail
# rsync -e execs its argv directly, so the locale is set here for ssh and rsync.
export LC_ALL=C
src=${remotePath(plan.source)}
echo "[transfer] $src -> "${shQuote(`${target}:${plan.dest}`)}
rsync ${args.join(" ")} 2>&1 | python3 -c ${shQuote(THROTTLE)}
rc=\${PIPESTATUS[0]}
if ((rc == 0)); then echo "[transfer] complete"; exit 0; fi
# Exit 24 means source files vanished mid-run; the rest was copied, as in remote_sync.
if ((rc == 24)); then echo "[transfer] complete; rsync exit 24: some source files disappeared while the copy ran"; exit 0; fi
${EXIT_REASONS}
echo "[transfer] rsync exit $rc: $why"
# stderr is kept apart: ssh may print a banner there, and it must not reach the arithmetic.
if answer=$(${hop(plan.target)} ${shQuote(target)} ${shQuote(freeSpaceProbe(dest))} 2>&1); then
  free=\${answer##*$'\\n'}
  if [[ $free =~ ^[0-9]+$ ]]; then
    echo "[transfer] destination answers now; free space there: $((free / 1024)) MiB"
  else
    echo "[transfer] destination answers now; its free space could not be read"
  fi
else
  echo "[transfer] destination does not answer now: $answer"
fi
echo "[transfer] partial files were kept; submit the same transfer again to resume"
exit "$rc"
`;
}

function size(kb: number): string {
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = kb;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Turn the preflight output into the lines the caller reads. */
export function preflightReport(stdout: string): string {
  const number = (name: string) => {
    const match = new RegExp(`^${name} (\\d+)$`, "m").exec(stdout);
    return match ? Number(match[1]) : undefined;
  };
  const free = number("FREE_KB");
  const source = number("SIZE_KB");
  const lines = [
    source === undefined
      ? "source size: not measured"
      : `source size: ${size(source)} (before excludes)`,
    free === undefined
      ? "destination free: unknown"
      : `destination free: ${size(free)}`,
  ];
  if (source !== undefined && free !== undefined && source > free)
    lines.push(
      "[warning] The source is larger than the free space on the destination. The copy will fail unless the excludes or files already there make up the difference.",
    );
  return lines.join("\n");
}
