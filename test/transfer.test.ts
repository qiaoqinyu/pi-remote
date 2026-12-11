import assert from "node:assert/strict";
import test from "node:test";
import {
  checkDestination,
  preflightCommand,
  resolveDestination,
  transferCommand,
  type TransferPlan,
} from "../src/transfer.ts";

const plan: TransferPlan = {
  host: "source-host",
  source: "~/data/",
  dest: "/srv/data",
  target: { user: "root", hostname: "10.0.0.27", port: 2222 },
  exclude: ["__pycache__"],
  mode: "overwrite",
};

test("a transfer destination may be an alias, user@host, IPv6 or a long FQDN", () => {
  for (const to of [
    "gpu2",
    "root@10.0.0.27",
    "user@2001:db8::1",
    `${"a".repeat(60)}.${"b".repeat(60)}.example.com`,
  ])
    assert.equal(checkDestination(to), to);
  for (const to of ["", "-oProxyCommand=x", "a b", "a\nb", "a\tb", "x\u0000y"])
    assert.throws(() => checkDestination(to), /Invalid transfer destination/);
});

test("both transfer scripts fix the locale, but the hop starts with ssh itself", () => {
  for (const script of [preflightCommand(plan), transferCommand(plan)])
    assert.match(script, /^set -uo pipefail\n[\s\S]*?\nexport LC_ALL=C\n/);
  const command = transferCommand(plan);
  // rsync -e splits on whitespace and execs argv[0]; an assignment there would fail
  // with "Failed to exec LC_ALL=C". The exported locale covers ssh and rsync.
  assert.match(command, /-e 'ssh -o BatchMode=yes/);
  assert.doesNotMatch(command, /-e 'LC_ALL=C/);
});

test("exit 24 from rsync ends a transfer as a completed copy", () => {
  const command = transferCommand(plan);
  assert.match(
    command,
    /if \(\(rc == 24\)\); then echo "\[transfer\] complete; rsync exit 24: some source files disappeared while the copy ran"; exit 0; fi/,
  );
  // The message must come before the failure branches, which would otherwise name 24
  // and ask for a resume.
  assert.ok(command.indexOf("rc == 24") < command.indexOf("case $rc in"));
  assert.match(
    command,
    /if \(\(rc == 0\)\); then echo "\[transfer\] complete"; exit 0; fi/,
  );
  assert.doesNotMatch(command, /\n\s*24\)/);
});

test("resolveDestination validates its argument itself and preflight parses multi-line rsync versions", async () => {
  await assert.rejects(
    resolveDestination("-oProxyCommand=echo"),
    /Invalid transfer destination/,
  );
  assert.doesNotMatch(preflightCommand(plan), /sed -n '1s\//);
});
