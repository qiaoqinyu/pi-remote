import { randomBytes } from "node:crypto";

/** sshd hands the remote command to the login shell as one argv string; Linux caps one string at 128 KiB. */
export const MAX_COMMAND_BYTES = 64 * 1024;

/**
 * Host aliases become socket file names and rsync `host:path` specs, and rsync splits `-e` on whitespace.
 * Reject characters that would break any of those, plus a leading `-` that ssh would read as an option.
 */
export function checkAlias(alias: string): string {
  if (
    alias === "." ||
    alias === ".." ||
    !/^[^\s\x00-\x1f\x7f%/\\'":-][^\s\x00-\x1f\x7f%/\\'":]{0,63}$/u.test(alias)
  ) {
    throw new Error(`Invalid SSH host alias: ${JSON.stringify(alias)}`);
  }
  return alias;
}

export function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Quote a remote path, keeping a leading `~` expandable. */
export function remotePath(path: string): string {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return `"$HOME"${shQuote(path.slice(1))}`;
  return shQuote(path);
}

export const DEFAULT_TIMEOUT_SECONDS = 120;

/** One rule for every timeout that reaches `setTimeout` or a remote deadline. */
export function validateTimeout(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2147483647)
    throw new Error("Invalid timeout");
  return seconds;
}

export interface RemoteScript {
  /** Argument for `ssh host <remoteCommand>`; safe for any POSIX login shell. */
  remoteCommand: string;
  nonce: string;
}

/**
 * Wrap a command so the remote side reports its process group and final working directory on stderr.
 * The script travels base64-encoded in argv, so commands that read stdin cannot consume it.
 */
export function buildRemoteCommand(
  command: string,
  cwd?: string,
  timeoutSeconds: number = DEFAULT_TIMEOUT_SECONDS,
): RemoteScript {
  validateTimeout(timeoutSeconds);
  if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) {
    throw new Error(
      `Command exceeds ${MAX_COMMAND_BYTES} bytes; copy a script with remote_sync and run it instead.`,
    );
  }
  const nonce = `__PI_REMOTE_${randomBytes(8).toString("hex")}__`;
  const lines = [
    `printf '%s PID %s\\n' '${nonce}' "$$" >&2`,
    ...(cwd === undefined
      ? []
      : [
          `cd -- ${remotePath(cwd)} || { printf '\\n%s CD_FAILED\\n' '${nonce}' >&2; exit 97; }`,
        ]),
    `trap 'printf "\\n%s CWD %s\\n" "${nonce}" "$PWD" >&2' EXIT`,
    command,
    "",
  ];
  const encoded = Buffer.from(lines.join("\n")).toString("base64");
  // The supervisor owns a fresh process group. SSH stdin is a cancellation channel;
  // the remote deadline still applies when the network cannot deliver cancellation.
  const supervisor = `import base64, os, select, signal, subprocess, sys, threading, time
payload, nonce, seconds = sys.argv[1:]
p = subprocess.Popen(['bash', '-c', base64.b64decode(payload), 'pi-remote'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
# A self-pipe wakes the loop as soon as the child exits or a forward thread ends,
# so a fast command returns at once instead of waiting for a poll interval.
sig_r, sig_w = os.pipe()
done_r, done_w = os.pipe()
for fd in (sig_r, sig_w, done_r, done_w): os.set_blocking(fd, False)
signal.set_wakeup_fd(sig_w)
signal.signal(signal.SIGCHLD, lambda *args: None)
# A thread that ended still reports is_alive() for a moment. Record the pipe's
# end before the wakeup, so a fast command exits on the same pass.
finished = [False, False]
def forward(index, source, target):
    try:
        while block := os.read(source.fileno(), 65536):
            while block:
                block = block[os.write(target, block):]
    except BrokenPipeError:
        pass
    finally:
        source.close()
        finished[index] = True
        try: os.write(done_w, b'.')
        except OSError: pass
streams = [threading.Thread(target=forward, args=(index, source, fd), daemon=True) for index, (source, fd) in enumerate([(p.stdout, 1), (p.stderr, 2)])]
for stream in streams: stream.start()
def drain(fd):
    try: os.read(fd, 4096)
    except OSError: pass
def stop():
    try:
        os.killpg(p.pid, signal.SIGTERM)
        time.sleep(0.5)
        os.killpg(p.pid, signal.SIGKILL)
    # macOS answers EPERM, not ESRCH, when only a zombie is left in the group.
    except (ProcessLookupError, PermissionError):
        pass
    print('\\n' + nonce + ' STOP', file=sys.stderr, flush=True)
deadline = time.monotonic() + float(seconds)
inputs = [0, sig_r, done_r]
exited_since = None
while True:
    rc = p.poll()
    if rc is not None and exited_since is None:
        exited_since = time.monotonic()
    # Wake at the deadline, at the end of the detached grace period, and as a backstop
    # for a pipe that fills with wakeup bytes before this loop drains it.
    wait = 0.5
    if exited_since is not None:
        wait = max(0.0, 1.0 - (time.monotonic() - exited_since))
    remaining = deadline - time.monotonic()
    ready = select.select(inputs, [], [], max(0.0, min(wait, remaining)))[0]
    if sig_r in ready: drain(sig_r)
    if done_r in ready: drain(done_r)
    cancel = None
    if 0 in ready:
        cancel = os.read(0, 1)
        if cancel == b'': inputs.remove(0)
    if cancel or time.monotonic() >= deadline:
        stop()
        sys.exit(124)
    rc = p.poll()
    if rc is not None:
        if all(finished):
            sys.exit(rc if rc >= 0 else 128 - rc)
        # A background child can inherit the pipes after the main command exits.
        # Report that state instead of waiting for the deadline and calling it a timeout.
        if exited_since is None:
            exited_since = time.monotonic()
        elif time.monotonic() - exited_since >= 1:
            print('\\n' + nonce + ' DETACHED', file=sys.stderr, flush=True)
            sys.exit(rc if rc >= 0 else 128 - rc)`;
  const remoteCommand = [
    // Distinguish an SSH failure from a remote host that cannot run the supervisor.
    `printf '%s READY\\n' '${nonce}' >&2`,
    `command -v python3 >/dev/null 2>&1 || { printf '%s\\n' 'pi-remote: python3 3.8+ is required on the remote host' >&2; exit 96; }`,
    `exec python3 -c ${shQuote(supervisor)} ${encoded} ${nonce} ${timeoutSeconds}`,
  ].join("; ");
  return { nonce, remoteCommand };
}

/** Every line the wrapper writes to stderr; previews and cached files keep none of them. */
export function markerLinePattern(nonce: string): RegExp {
  return new RegExp(
    `^${nonce} (?:READY|PID \\d+|CWD .*|CD_FAILED|STOP|DETACHED)\\r?$`,
  );
}

/** Markers printed with a leading newline so they start on their own line. */
export function isLeadingBlankMarker(line: string, nonce: string): boolean {
  return new RegExp(`^${nonce} (?:CWD |CD_FAILED$|STOP$|DETACHED$)`).test(line);
}

/** True once the remote host has started either the wrapper shell or its command. */
export function hasStartedMarker(text: string, nonce: string): boolean {
  return text.includes(`${nonce} READY\n`) || text.includes(`${nonce} PID `);
}

export interface ParsedStderr {
  stderr: string;
  pid?: number;
  cwd?: string;
  /** The requested cwd could not be entered; the command never ran. */
  cwdFailed?: boolean;
  shellStarted?: boolean;
  detached?: boolean;
  stopAcknowledged?: boolean;
}

/** Remove the wrapper's marker lines. A missing CWD marker means the shell was replaced or killed. */
export function parseStderr(raw: string, nonce: string): ParsedStderr {
  const result: ParsedStderr = { stderr: raw };
  const readyLine = `${nonce} READY\n`;
  if (result.stderr.includes(readyLine)) {
    result.shellStarted = true;
    result.stderr = result.stderr.replace(readyLine, "");
  }
  const cwdFailedMarker = `\n${nonce} CD_FAILED\n`;
  if (result.stderr.includes(cwdFailedMarker)) {
    result.cwdFailed = true;
    result.stderr = result.stderr.replace(cwdFailedMarker, "");
  }
  const stopMarker = `\n${nonce} STOP`;
  if (result.stderr.includes(stopMarker)) {
    result.stopAcknowledged = true;
    result.stderr = result.stderr
      .replace(`${stopMarker}\n`, "")
      .replace(stopMarker, "");
  }
  const detachedMarker = `\n${nonce} DETACHED`;
  if (result.stderr.includes(detachedMarker)) {
    result.detached = true;
    // The supervisor always ends the marker with a newline; drop it with the marker,
    // so the next call's cwd cannot pick up an empty trailing line.
    result.stderr = result.stderr
      .replace(`${detachedMarker}\n`, "")
      .replace(detachedMarker, "");
  }
  const pidLine = new RegExp(`${nonce} PID (\\d+)\\n`);
  const pidMatch = result.stderr.match(pidLine);
  if (pidMatch) {
    result.pid = Number(pidMatch[1]);
    result.stderr = result.stderr.replace(pidLine, "");
  }
  // The cwd is the rest of the marker line only. Anything a background child wrote
  // after that line is its stderr, not part of the path.
  const cwdMarker = `\n${nonce} CWD `;
  const cwdStart = result.stderr.lastIndexOf(cwdMarker);
  if (cwdStart !== -1) {
    const valueStart = cwdStart + cwdMarker.length;
    const newline = result.stderr.indexOf("\n", valueStart);
    const valueEnd = newline === -1 ? result.stderr.length : newline;
    result.cwd = result.stderr.slice(valueStart, valueEnd);
    const before = result.stderr.slice(0, cwdStart);
    const after = newline === -1 ? "" : result.stderr.slice(newline + 1);
    // The marker started on its own line; keep a line break only when the text
    // before it did not end one, so joining the remainder cannot glue lines.
    result.stderr =
      before + (after && before && !before.endsWith("\n") ? "\n" : "") + after;
  }
  return result;
}
