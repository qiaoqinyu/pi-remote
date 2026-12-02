# pi-remote

Gives the model SSH command, file-sync, and durable-job tools for hosts in `~/.ssh/config`. The `/remote` command lists connections and jobs, and disconnects the Pi-owned connections the tools use.

## Install

```sh
pi install git:github.com/qiaoqinyu/pi-remote
```

The local machine needs `ssh` and, for `remote_sync`, `rsync` 3.0 or newer. macOS ships openrsync, which reports 2.6.9: run `brew install rsync`. `remote_sync` searches `PATH` and then `/opt/homebrew/bin` and `/usr/local/bin` for the first rsync that is new enough, so the Homebrew binary is used even when `/usr/bin` comes first in `PATH`. Each remote host needs `bash` and `python3` 3.8 or newer. A `transfer` also needs `rsync` on both remote hosts: 3.1 or newer on the source host, 3.0 or newer on the destination.

## Tools

- `remote(host, command, cwd?, timeout?)` runs a bash script on the host with no extra SSH quoting. The final directory is remembered per host in the active session branch. `/tree` navigation restores that branch's directories. If a remembered directory no longer exists, the wrapper reports it explicitly, the tool clears the entry, and the next call starts in the remote home directory. An explicitly supplied invalid `cwd` does not clear remembered state.
- Both stdout and stderr stream to the tool preview; a switch to stderr is marked and shown with a warning color and a left bar. The final result keeps at most 2000 lines or 50 KB; oversized streams are spooled to private local cache files, and the path is a clickable link in terminals that support it. UTF-8 output split across network chunks is decoded without replacement characters at chunk boundaries.
- On timeout (default 120 s) or Esc, a remote Python 3.8+ supervisor sends TERM then KILL to the command's process group. If SSH cannot deliver the acknowledgement, the result says the remote state is unknown; the supervisor also enforces its own deadline. A host without `python3` exits with code 96 and an explicit prerequisite error rather than `ssh failed`.
- If the main command exits but a background child keeps stdout or stderr open, the supervisor reports that condition after a short grace period instead of waiting for the deadline. Redirect detached processes or use `remote_job`.
- `remote_sync(host, direction, local, remote, exclude?, mode?, dry_run?, timeout?)` runs `rsync -az --stats` over the same connection. It never deletes files. A relative remote path resolves against the remembered directory. The default timeout is 600 s and can be changed per call. Timeout and cancellation messages explain that partial files are kept and retrying resumes the transfer. rsync exit 24 (source files vanished while the copy ran, as logs and caches do) counts as a completed copy with a note. Output is streamed and spooled to a private cache file instead of a fixed buffer, so a long file list cannot stop the copy; the result names the cached file when the preview was cut. The collapsed row shows a summary (files, bytes sent, or bytes received for a pull, plus rate) and, for a dry run, the first changed paths; expand it for the full rsync output and the exclude list. rsync 3.1 and newer also prints one progress line during the copy.
  - `mode` says what an existing destination file means. `overwrite` (default) replaces a file whose size or modification time differs, keeping partial files for the next attempt. `new_only` copies only files that are missing and leaves existing ones untouched; it keeps a partial file in `.pi-remote-partial` next to its target, so an interrupted file is never mistaken for a finished one and is completed on the next run. `checksum` compares file contents instead of size and time; it is slower and verifies every file.
  - `dry_run: true` lists what would be copied, one itemized line per file, and copies nothing.
- `remote_job` submits long work with an explicit `slurm` or `process` backend. Use the returned UUID for `status`, `wait`, `logs`, or `cancel`. `forget` removes only local registration metadata; it does not cancel remote work. `forget` with `finished: true` removes every record the remote side confirmed is over, and keeps the rest; with `host` it checks and removes only that host's records.
- `remote_job(action="transfer", host, to, source, dest, exclude?, mode?)` copies a file or directory from one remote host straight to another. See [Transfers between hosts](#transfers-between-hosts).
- All three tools declare an output schema, annotations and `structuredContent` for Pi's `codemode`: scripts read `exit_code`, `stdout`/`stderr`, copy stats, job lists and log offsets as fields instead of parsing the text. A non-zero remote exit code still returns `isError: true` with its structured fields filled in.

## Display

Each tool draws its own row in the terminal, in the style of the built-in bash and codemode rows. The row shows the host and the command with bash syntax highlighting. Below it are the last 8 lines of output, one status line (`✓ exit 0 · <cwd>`, `✗ exit 1`, `✓ ok` for `remote_sync`, or the colored job state for `remote_job status` and `wait`), and `Elapsed`/`Took` timing. The elapsed time updates every second, also during a silent `remote_job wait`. The expand key (`ctrl+o` by default) shows the full command and output. Output colors and cursor movement from the remote side are removed, and a progress line that rewrites itself with carriage returns is shown in its latest state. These changes apply to the display only; the text the model reads does not change.

## Connections

Each host gets its own ControlMaster socket in `~/.pi/agent/remote/<alias>`, separate from the `~/.ssh/ctrl-*` sockets used by terminals. A master exits after 30 minutes idle. Quitting one Pi session does not stop the shared master.

- `/remote`, `/remote list` and `/remote jobs` open an interactive panel in the TUI. `/remote` and `/remote list` start on the Connections tab, `/remote jobs` on the Jobs tab; Tab or the left/right keys switch. In Connections, up/down select a host, `d` disconnects it, `D` disconnects all, and `r` refreshes and removes stale sockets. In Jobs, up/down select a job, Enter previews its newest log, `c` cancels a running or pending job, `f` removes every finished local record, and `r` refreshes the states. Esc or `q` closes the panel. In RPC and print modes the same commands keep their text output, and `/remote refresh` and `/remote disconnect <host|all>` always use notifications.
- The non-interactive `/remote list` shows each host, master PID, stale socket or check error, and remembered cwd.
- `/remote jobs` as text shows every registered job, newest first, with its current state. Jobs the remote side confirmed are over are marked `(finished)`.
- `/remote refresh`: checks all sockets and removes stale ones without closing live connections.
- `/remote disconnect <host|all>`: closes the selected masters immediately and removes stale sockets. `/remote close` is an alias. Disconnecting ends commands running over that master but does not cancel submitted jobs.
- A host can be disconnected by its old alias after it is renamed or removed from SSH config. If the SSH control command cannot handle the old alias, Pi terminates the master PID obtained from that exact Pi-owned socket.

The footer shows `remote: <hosts>` while sockets exist and refreshes every 60 seconds. Tool calls and `/remote` commands refresh it immediately.

## Jobs and logs

Slurm uses the submitted script's resource directives. Job stdout/stderr go to private files under `$HOME/.local/state/pi-remote/jobs/<id>/` (HOME must be shared with compute nodes). Only registration metadata is stored locally in `remote-jobs/`.

A `process` job runs its command with `bash -c`. The exit code of a pipeline is the exit code of its last stage; start the command with `set -o pipefail` when an earlier stage must fail the job.

`status` prints one line. For a `process` job it is `running elapsed=42s started=<UTC time>`, or `completed 0`, `failed <code>` or `cancelled <code>` followed by `elapsed=<n>s ended=<UTC time>`. Jobs submitted by a version before 0.5.0 report the bare state. `unknown` means the worker is gone and left no result.

A `process` job has no timeout state: it runs until it ends or is cancelled, and `wait` only stops waiting. A `slurm` job reports the states of its queue. A `slurm` status line carries no run time.

`wait(id, timeout?)` blocks until the job ends or the timeout passes (default 300 s) and then prints the status line. The polling runs on the remote host inside one SSH call. A timeout never stops the job; call `wait` again.

`logs(id, lines?, pattern?, offset?)` reads the job's log on the remote host:

- Without `offset` it returns the newest `lines` lines (default 100, at most 2000).
- `pattern` is a Python regular expression; only matching lines are returned.
- Every answer ends with `[<file>: <size> bytes; next offset <n>]`. Pass that number as `offset` to get only complete lines written since then, oldest first. A line that is still being written is not returned until it is complete.
- A progress line that rewrites itself with carriage returns is shown in its latest state.
- A `pattern` searches the newest lines first, one 8 MiB window at a time, and stops when `lines` matches are found. A pattern that matches nothing searches at most the last 64 MiB and the footer says so.
- When the command redirects its own output, name that file as `log` at submit. `logs` then reads it first, and `output.log` only when it holds something.
- An answer stops at about 40 000 characters, and a single line is cut at 2 000 characters, so that a log line cannot flood the reply. When the size limit, and not `lines`, ended the answer, the footer says `; cut at the size budget after <n> lines`. A line longer than 2 000 characters is marked `[line cut, <n> more characters]`.
- `offset` reads the job's main log only: the file named as `log`, otherwise `output.log`. A slurm job's `error.log` is part of the answer only when no offset is given.

A pattern matches text, not meaning: a warning that contains `RuntimeError` matches `RuntimeError`. A job should report failure through its exit code, which `status` and `wait` show, and a task that must detect a failure in its own output should do that inside the job and exit non-zero.

### Jobs across machines

Each job directory on the host holds `meta.json` with the name, backend, creation time, the `note` given at submit and the command. So a job does not depend on the machine that submitted it:

- `list` shows the jobs registered on this machine.
- `list` with `host` shows every job on that host. Jobs from another machine are marked `(not registered here)`.
- Passing `host` together with `id` to `status`, `wait`, `logs` or `cancel` reads the job from the host and registers it here. Later calls need only the id.

Use `note` to record what a job is for and what it leaves behind, for example a directory that must be kept until someone confirms its removal. pi-remote never deletes remote files or job directories.

Job status uses one SSH invocation per batch, with different hosts queried in parallel and the jobs of one host split into batches that stay well inside the command size limit. An unreachable host does not delay other hosts. Corrupt local records produce warnings instead of blocking the whole list. Local records are never deleted on their own. A record is marked `(finished)` only when a successful query reported a terminal state, and `remote_job(action="forget", finished=true)` removes exactly those records. A preempted job may be requeued, and an unreadable state is never terminal, so neither loses its record. Cleanup happens when you ask for it, because listing is the only time a state is observed.

Large command output uses `remote-output-cache/` in the Pi agent directory. There are 64 shared slots of 16 MiB each (1 GiB total); stdout and stderr may each occupy one slot. Once full, previews still work, but the full stream is not saved. Entries older than seven days and orphan slots older than one hour are pruned. Truncated previews and sync logs are saved separately under `remote-output-cache/spill/`, which keeps the newest 32 files, so a long run of truncated previews cannot take the slots that oversized output needs. Remote logs and project files are never pruned.

## Transfers between hosts

`remote_job(action="transfer", host, to, source, dest)` runs `rsync -a --partial` on the source host (`host`) and pushes to the destination (`to`). The data does not pass through this machine, and the copy continues when this machine disconnects. It is an ordinary `process` job: use `wait`, `logs`, `cancel` and `list` with its id.

- `to` is an alias from this machine's SSH config, or `user@address`. Only its address, user and port are used. The source host connects directly with its own key; a `ProxyJump` or `IdentityFile` configured on this machine does not apply there.
- `source` follows rsync: a trailing `/` copies the directory contents. The parent directory of `dest` must exist.
- `exclude` and `mode` work as in `remote_sync`.

Before anything starts, a check runs on the source host. The transfer is refused, with the reason, when:

- the source path does not exist, rsync is missing on either host, or rsync on the source host is older than 3.1;
- the source host does not know the destination's host key, or has no private key, or its key is not accepted;
- the destination cannot be reached, or the parent directory of `dest` does not exist.

The version of rsync on the destination is not checked; one older than 3.0 makes the job fail with the rsync error in its log.

A refused transfer registers nothing and starts nothing. An accepted one reports the source size (before excludes) and the free space on the destination, and warns when the source is larger. The size scan stops after 20 seconds; when it does not finish, the report says `source size: not measured` instead of keeping the submission waiting.

`logs` with `lines: 3` shows the progress as a percentage of the whole copy. The log keeps one progress state every few seconds, not one per file. During the copy that percentage and the byte count are the only progress available: the size of the destination directory and its free space are read before the copy starts and again after it fails, not while it runs. When rsync fails, the log gives its exit code and what that code means, says whether the destination still answers and how much space is free there, and notes that partial files were kept. Submit the same transfer again to resume.

pi-remote does not create keys or accept host keys on your behalf. On a cluster whose nodes log in to each other by password only, a transfer needs a key on the source host first.

## Limits

- No tty. Interactive programs such as `top`, `vim`, or password prompts do not work. Prefer `sbatch` for training.
- The command is limited to 64 KB. For larger scripts, copy them with `remote_sync` first.
- Only cwd persists between calls. Environment variables and `conda activate` do not, so put them in the same script.
- stdout and stderr travel on separate pipes, so their relative order is not preserved. The final result shows all stdout followed by all stderr, and the live preview follows the order the chunks arrived in.
- A command's own `trap ... EXIT` overrides the wrapper's cwd-reporting trap; the final cwd is then unavailable, even though the exit code is reported normally.
- If the requested cwd cannot be entered, the command does not run and the tool reports that the directory was unavailable. The exit code is 97, the same as a command that chooses 97 itself: check the reported reason, not the number.
- The base64-encoded command travels in remote process arguments and can be visible to other users through `ps`, especially on shared login nodes. Do not put secrets in commands.
- The same arguments carry the nonce that marks the wrapper's own stderr lines, so a command can read it and forge a final working directory or a cancellation acknowledgement. Treat the remembered cwd and the "remote cancellation acknowledged" note as hints about your own commands, not as a boundary against the remote host.
- Processes that deliberately leave the supervisor's process group are outside the cancellation guarantee.

## Development

```sh
npm install --legacy-peer-deps
npm test
npm run typecheck
npm run format:check
```

`test/link-deps.mjs` links peer dependencies from the currently installed Pi release before tests and type checks. No manual re-pointing is needed after a Pi upgrade. When no Pi install is present it does nothing, which is how CI resolves the host packages from the registry instead.

`package-lock.json` is not committed: its peer-dependency entries point inside the local Pi install, so the same file cannot describe another machine.

Changes are listed in [CHANGELOG.md](CHANGELOG.md). Released under the [MIT license](LICENSE).
