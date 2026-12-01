# Changelog

## Unreleased

### Added

- `remote`, `remote_sync` and `remote_job` draw their own terminal rows: the
  host, the bash-highlighted command, the last lines of output, a colored
  status line and a live `Elapsed`/`Took` timer. The expand key shows the full
  command and output. The text the model reads is unchanged.

### Changed

- The notes after `remote` output (truncation, detached streams, cleared cwd)
  now come before the final `[host: status]` line, one per line.

### Fixed

- `remote_sync` reported a filled 4 MB output buffer as a timeout on a dry run
  and as `exit unknown` otherwise. The status now names the buffer and says
  whether anything may have been copied.
- `remote_job(action="logs")` with a `pattern` read the whole log. It now walks
  back from the end one 8 MiB window at a time and stops when it has the newest
  matching lines; a pattern that matches nothing searches at most 64 MiB and
  says so.
- `remote_sync` treats rsync exit 24 (source files vanished while the copy ran)
  as a completed copy with a note, not as a failure. It is normal on live
  directories such as logs or caches.
- Registering a job whose local record exists but failed validation replaces
  that record and keeps a copy, instead of failing with a bare `EEXIST`.
- A remembered remote working directory of `/` produced `//path` in the rsync
  spec.
- The extension test no longer fails on macOS when the default temporary
  directory makes an ssh control socket path longer than the 90-byte limit.
- `package.json` declares the host packages as optional peers and `.npmrc` sets
  `legacy-peer-deps`, so `npm install` no longer downloads registry copies of
  `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai` or `typebox`. A
  typecheck therefore always uses the build the running Pi provides.

## 0.5.0

### Added

- `remote_job(action="wait")` blocks until a job ends or a timeout passes. The
  polling runs on the remote host inside one SSH call, so it replaces a loop of
  `sleep` and `ps`. A timeout never stops the job.
- `remote_job(action="logs")` takes `lines`, `pattern` and `offset`. Every answer
  ends with the byte offset to continue from, so a caller can read only complete
  lines written since the last call. A progress line that rewrites itself is shown
  in its latest state.
- `submit` takes `log`, the file a command writes itself, and `logs` reads it
  first. Before, `logs` read only `output.log`, which is empty when the command
  redirects its output.
- `submit` takes `note`, and each job directory on the host holds `meta.json`.
  `list` with `host` shows every job on that host, also those another machine
  submitted, and `host` together with `id` takes such a job over.
- `remote_job(action="transfer")` copies between two remote hosts with rsync, as a
  job on the source host. A check on the source host refuses the transfer, with the
  reason, when the login to the destination cannot work, including a source host
  that has no private key. The log shows progress, and a failed copy says what
  the rsync exit code means and whether the destination still answers.
- `remote_sync` takes `mode` (`overwrite`, `new_only`, `checksum`) and `dry_run`.
- `remote_job` has prompt guidelines: use it instead of `setsid`, `nohup` or a
  PID file, and use `wait` and `logs` instead of polling by hand.

### Fixed

- A failed transfer no longer loses its own diagnosis. The free-space check after
  the failure put ssh's stderr into the same value as the number of kilobytes, so
  the arithmetic failed under `set -u` and the job reported that error instead of
  the rsync exit code. A banner from ssh is now ignored, and the log says the free
  space could not be read when the value is not a number.
- A transfer reports the source size on a machine without a `timeout` command,
  which includes a plain macOS. The scan is bounded by a background watchdog
  instead, and still stops after 20 seconds.
- `logs` no longer returns fewer lines than requested without saying why. An answer
  stopped by the 40 000-character limit ends with `; cut at the size budget after
<n> lines`.
- `remote_sync` with `dry_run` that is aborted or times out says nothing was copied,
  instead of offering to resume partial files from a copy that never ran.

- `remote_sync` works on macOS after `brew install rsync`. It called `rsync` by
  name, and `/usr/bin` usually comes before `/opt/homebrew/bin` in `PATH`, so it
  ran the system openrsync, which rejects `-s`. It now searches `PATH` and the
  usual install locations for the first rsync 3.0 or newer, and names the binaries
  it rejected when none is found.
- A cancelled `process` job on a host without `/proc` (macOS, BSD) records its
  result. The worker stopped on `EPERM` from `killpg` when only a zombie was left
  in the group, and `status` stayed `unknown`. Status on such hosts identifies the
  worker with `ps`.

### Changed

- `list` marks each job with `created=<time>` and `# <note>` after its state. The
  state and the `(finished)` marker keep their position, so an existing reader
  still finds both.
- `wait`, and the note `wait` appends while a job still runs, decide "this will not
  change again" with `isFinishedState`, which reads the terminal set
  `isTerminalState` already owned. Before, the wait loop carried a second list of
  states of its own.

- `process` job status carries the run time and the start or end time. The first
  words are unchanged (`running`, `completed 0`, `failed 7`), and jobs submitted
  by an older version report the bare state.
- The tool description says that `process` jobs run with `bash -c`, so a pipeline
  needs `set -o pipefail` for an early stage to fail the job.

## 0.4.0

### Fixed

- `remote_job` with the `slurm` backend now works against a real `sbatch`.
  `sbatch --parsable` prints the job id without a trailing newline, so the saved
  record made `read` return 1 under `set -e` and every `status` and `cancel`
  call failed with an empty error. The record is now written with a newline, and
  reading it tolerates records that were saved before this fix.
- Truncated previews and sync logs no longer consume the 64 streaming output
  slots. They are saved under `remote-output-cache/spill/`, which keeps the
  newest 32 files. Before, 64 truncated previews within the seven-day retention
  window left oversized stdout and stderr uncached for the rest of the week.

### Changed

- The README notes that a command can read the wrapper's nonce from its own
  arguments and forge a cwd or cancellation marker, so those notes describe your
  own commands rather than a boundary against the remote host.

## 0.3.0

### Added

- `/remote jobs` marks jobs whose remote state is terminal with `(finished)` and
  says how many there are.
- `remote_job(action="forget", finished=true)` removes every record the remote
  side confirmed is over, in one call. Running jobs, jobs whose state could not
  be read, and preempted jobs that may be requeued keep their records. The
  remote side is queried with the same batched status calls as the listing.

### Changed

- Job state classification lives in one place (`isTerminalState`), so the marker
  and the cleanup can never disagree about what "finished" means.

## 0.2.0

### Fixed

- Cached output files (`remote-output-cache/`) no longer contain the wrapper's
  `READY`, `PID`, `CD_FAILED`, `STOP`, `DETACHED` and `CWD` marker lines. Only the
  command's own output is stored, so reading a cached stream shows what the
  command printed.
- A remembered working directory is cleared only when the wrapper reports that it
  could not be entered. A command that exits 97 on its own, or resets traps, no
  longer discards the remembered directory.
- `remote_job` status keeps working when many jobs are registered. Status
  commands are batched per host instead of building one script that exceeded the
  64 KB command limit (123 Slurm jobs were enough to break the whole listing).
- `remote_sync` uses `--stats` instead of `--info=stats1,progress0`, which does
  not exist in rsync 3.0 and older.
- Slurm status and cancel build their `-M` arguments from positional parameters,
  so they also work on bash versions before 4.4 (RHEL/CentOS 7), where expanding
  an empty array under `set -u` is an error.
- A missing local `ssh` binary now reports "ssh is not installed on this machine"
  instead of a raw `spawn ssh ENOENT`.
- `remote_job` lists the newest registration first instead of sorting by random
  UUID.

### Changed

- Preview updates during `remote` are throttled to one per 100 ms.
- Timeout validation lives in one place (`validateTimeout`), and the default
  timeout has a single owner.
- `test/link-deps.mjs` skips linking when no Pi install is present (so CI works),
  and warns when a real `node_modules` copy shadows the linked Pi release.

### Meta

- Released under the MIT license.

### Documentation

- Added install instructions, the `/remote jobs` verb, and the rsync, stream
  ordering and cwd-reporting limits.
