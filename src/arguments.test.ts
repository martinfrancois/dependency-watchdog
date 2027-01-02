import assert from "node:assert/strict";
import { test } from "node:test";

import { parseDryRun, parseMergeGate, parseRecovery, parseWatchdog, UsageError } from "./arguments.ts";
import { runMergeGate } from "./merge-gate.ts";
import { runSweep } from "./notifications.ts";
import { runPrune } from "./prune.ts";
import { runRecovery } from "./recovery-runtime.ts";
import { runMirror } from "./tumbleweed-mirror.ts";
import { runWatchdog } from "./watchdog.ts";

test("prune, notifications and mirror parse dry-run independently on each call", () => {
  assert.equal(parseDryRun(["--dry-run"]), true);
  assert.equal(parseDryRun([]), false);
  assert.throws(() => parseDryRun(["--json"]));
});

test("watchdog JSON and dry-run are read-only", () => {
  assert.deepEqual(parseWatchdog([]), { readOnly: false, json: false });
  assert.deepEqual(parseWatchdog(["--dry-run"]), { readOnly: true, json: false });
  assert.deepEqual(parseWatchdog(["--json"]), { readOnly: true, json: true });
  assert.throws(() => parseWatchdog(["--dryrun"]), UsageError);
});

test("recovery requires a key for retry and accepts one action", () => {
  assert.equal(parseRecovery(["--retry", "task"]).retry, "task");
  assert.equal(parseRecovery(["--status"]).status, true);
  assert.equal(parseRecovery(["--watchdog-failure"])["watchdog-failure"], true);
  assert.throws(() => parseRecovery(["--retry"]));
  assert.throws(() => parseRecovery(["--retry="]));
  assert.throws(() => parseRecovery(["--status", "--watchdog-failure"]));
});

test("merge gate options do not shift the owner/repo or PR number", () => {
  for (const index of [0, 1, 2]) {
    const args = ["owner/repo", "123"];
    args.splice(index, 0, "--local-checks-passed");
    assert.deepEqual(parseMergeGate(args), { repo: "owner/repo", number: 123, localChecksPassed: true });
  }
  for (const args of [[], ["owner/repo"], ["owner", "1"], ["owner/repo", "0"], ["owner/repo", "1", "extra"]]) {
    assert.throws(() => parseMergeGate(args), /Expected owner\/repo/);
  }
});

const unexpected = async (): Promise<never> => { throw new Error("unexpected external call"); };
const commands: Record<string, (args: string[]) => Promise<void>> = {
  watchdog: runWatchdog,
  prune: args => runPrune({ discover: unexpected }, args),
  notifications: runSweep,
  recovery: args => runRecovery({}, args),
  mirror: args => runMirror(unexpected, args),
  mergeGate: args => runMergeGate(unexpected, args),
};
for (const [name, run] of Object.entries(commands)) {
  test(name + " rejects unexpected input before doing work", async () => {
    for (const flag of ["--dryrun", "--help"]) await assert.rejects(run([flag]), /Unknown option/);
    await assert.rejects(run(["extra"]), /positional|Expected owner\/repo/i);
  });
}
