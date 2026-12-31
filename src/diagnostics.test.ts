import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { inspect, deliver, forgetUnconfirmed, safeError } from "./diagnostics.ts";
import { DEFAULTS } from "./config.ts";
import { defaultDeps } from "./checks.ts";
import type { CheckRun, State, Finding } from "./types.ts";

const discovery = { owners: ["o"], repos: ["o/r"], excluded: [] };
const onlyPrs = { ...DEFAULTS, checks: { securityPrs: true, failingPrs: true, lockfileRefresh: false, staleExclusions: false, defaultBranchBroken: false } };
const oldPr = { number: 1, title: "update", html_url: "https://github.com/o/r/pull/1", created_at: "2020-01-01T00:00:00Z", labels: [{ name: "security" }], head: { ref: "renovate/x", sha: "abc" } };
const finding: Finding = { id: "security-pr:o/r#1", kind: "security PR unmerged", repo: "o/r", url: "u" };

test("scans two repositories at a time and keeps evidence and findings in discovery order", async () => {
  const repos = ["o/slow", "o/fast", "o/unavailable"];
  let active = 0, peak = 0;
  const calls: string[] = [];
  const report = await inspect(onlyPrs, { ...discovery, repos }, { seen: {} }, {
    ...defaultDeps,
    openPullRequests: async (repo) => {
      calls.push(repo);
      peak = Math.max(peak, ++active);
      if (repo === "o/slow") await setImmediate();
      await setImmediate();
      active--;
      if (repo === "o/unavailable") throw new Error("HTTP 503");
      return [oldPr];
    },
    checkStatus: async () => [],
  });
  assert.equal(peak, 2);
  assert.deepEqual(calls, repos);
  assert.equal(report.complete, false);
  assert.deepEqual(report.findings.map((f) => f.repo), ["o/slow", "o/fast"]);
  const enabled = report.checks.filter((c) => c.status !== "disabled");
  assert.deepEqual(enabled.map((c) => c.repo), repos.flatMap((repo) => [repo, repo]));
  for (const check of enabled) {
    if (check.repo === "o/unavailable") {
      assert.equal(check.status, "error");
      assert.deepEqual(check.evidence, []);
    } else {
      assert.equal(check.status, "completed");
      assert.deepEqual(check.evidence.map((e) => e.args[0]),
        check.check === "securityPrs" ? [check.repo, check.repo] : [check.repo]);
    }
  }
});

test("records disabled checks, cached API evidence, and suppresses duplicate security alerts", async () => {
  let calls = 0;
  const report = await inspect(onlyPrs, discovery, { seen: {} }, {
    ...defaultDeps,
    openPullRequests: async () => { calls++; return [oldPr]; },
    checkStatus: async () => [{ name: "test", conclusion: "failure" }],
  });
  assert.equal(calls, 1);
  assert.equal(report.findings.length, 1);
  assert.equal(report.checks.filter((c) => c.status === "disabled").length, 3);
  assert.equal(report.decisions[0]!.reason, "confirming");
  assert.ok(report.checks[0]!.evidence.length);
});

test("a failed repository does not keep a resolved finding from a repository it suffixes", async () => {
  const state: State = { seen: { "security-pr:my-org/app#1": { first: 1, notified: 2 } } };
  const report = await inspect(onlyPrs, { ...discovery, repos: ["org/app", "my-org/app"] }, state, {
    ...defaultDeps,
    openPullRequests: async (repo) => {
      if (repo === "org/app") throw new Error("HTTP 503");
      return [];
    },
    checkStatus: async () => [],
  });
  assert.equal(report.nextState.seen["security-pr:my-org/app#1"], undefined);
  assert.deepEqual(report.resolved, ["security-pr:my-org/app#1"]);
});

test("a failed lookup preserves notified incidents and invalidates unconfirmed sightings", async () => {
  const state: State = { seen: {
    [finding.id]: { first: 1, notified: 2 },
    "security-pr:o/r#2": { first: 1, notified: null },
  } };
  const report = await inspect(onlyPrs, discovery, state, {
    ...defaultDeps, openPullRequests: async () => { throw new Error("HTTP 503"); },
  });
  assert.equal(report.complete, false);
  assert.equal(report.nextState.seen[finding.id]!.notified, 2);
  assert.equal(report.nextState.seen["security-pr:o/r#2"], undefined);
  assert.equal(report.resolved.length, 0);
  assert.equal(report.checks.filter((c) => c.status === "error").length, 2);
});

test("a run that observed nothing keeps confirmed incidents and forgets unconfirmed sightings", () => {
  const state: State = { seen: { confirmed: { first: 1, notified: 2 }, sighted: { first: 1, notified: null } } };
  assert.deepEqual(forgetUnconfirmed(state), { seen: { confirmed: { first: 1, notified: 2 } } });
});

test("reports all suppressed findings and the next reminder date", async () => {
  const report = await inspect(onlyPrs, discovery, { seen: { [finding.id]: { first: 1, notified: Date.now() } } }, {
    ...defaultDeps, openPullRequests: async () => [oldPr], checkStatus: async () => [],
  });
  assert.equal(report.findings.length, 1);
  assert.equal(report.notifications.length, 0);
  assert.equal(report.decisions[0]!.reason, "cooldown");
  assert.ok(report.decisions[0]!.nextEligibleAt);
});

test("delivery checkpoints each success and leaves unsent messages retryable", async () => {
  const report = await inspect(onlyPrs, discovery, { seen: { [finding.id]: { first: 1, notified: null } } }, {
    ...defaultDeps, openPullRequests: async () => [oldPr], checkStatus: async () => [],
  });
  report.notifications.push({ ...finding, id: "second" });
  report.nextState.seen.second = { first: 1, notified: null };
  const checkpoints: State[] = [];
  await assert.rejects(deliver(report, async (f) => {
    if (f.id === "second") throw new Error("delivery failed");
  }, (state) => { checkpoints.push(structuredClone(state)); }), /delivery failed/);
  assert.equal(report.delivery[finding.id], "sent");
  assert.equal(report.delivery.second, "failed");
  assert.ok(checkpoints.at(-1)!.seen[finding.id]!.notified);
  assert.equal(checkpoints.at(-1)!.seen.second!.notified, null);
});

test("redacts credential URLs and control characters from diagnostics", () => {
  assert.equal(safeError(new Error("failed https://api.telegram.org/botsecret/sendMessage\u001b[31m")), "failed <redacted-url>");
});

test("allows the weekly prune to run before reporting matured exclusions", async () => {
  const settings = { ...onlyPrs, checks: { ...onlyPrs.checks, securityPrs: false, failingPrs: false, staleExclusions: true } };
  const deps = { ...defaultDeps, fileContents: async () => "minimumReleaseAgeExclude:\n  - x@1.0.0\n", publishedAt: async () => 1 };
  const id = "stale-exclusions:o/r";
  const recent = await inspect(settings, discovery, { seen: { [id]: { first: Date.now() - 2 * 86400_000, notified: null } } }, deps);
  assert.equal(recent.notifications.length, 0);
  assert.equal(recent.decisions[0]!.reason, "awaiting-prune");
  const overdue = await inspect(settings, discovery, { seen: { [id]: { first: Date.now() - 8 * 86400_000, notified: null } } }, deps);
  assert.equal(overdue.notifications.length, 1);
});

const blockedRun: CheckRun = { name: "ci", conclusion: "failure", steps: 0, started: "2026-01-01T00:00:00Z", completed: "2026-01-01T00:00:02Z" };
const undecidedRuns: Record<string, CheckRun[]> = {
  "still running": [{ name: "ci", conclusion: null }],
  cancelled: [{ name: "ci", conclusion: "cancelled" }],
  "not started yet": [],
  "blocked by billing beside a passing check": [blockedRun, { name: "preview", conclusion: "success" }],
};
const failed: CheckRun[] = [{ name: "ci", conclusion: "failure", steps: 3 }];
const passed: CheckRun[] = [{ name: "ci", conclusion: "success", steps: 3 }];

/** Watch one maintenance PR and one default branch across runs, delivering like the real job. */
function watch() {
  const settings = { ...DEFAULTS, checks: { ...DEFAULTS.checks, staleExclusions: false } };
  const maintenance = { ...oldPr, labels: [], head: { ref: "renovate/lock-file-maintenance", sha: "pr" } };
  const commit = (sha: string) => ({ sha, message: "chore(deps): x", author: "renovate[bot]", date: "2026-01-01T00:00:00Z", url: "u" });
  let state: State = { seen: {} };
  return {
    age: (days: number) => { for (const seen of Object.values(state.seen)) if (seen.notified) seen.notified -= days * 86400_000; },
    run: async (runs: Record<string, CheckRun[]>, commits = ["c1"], prs = [maintenance]) => {
      const report = await inspect(settings, discovery, state, {
        ...defaultDeps, openPullRequests: async () => prs, hasLockfile: async () => true,
        gh: async <T>() => ({ default_branch: "main" }) as T,
        recentCommits: async () => commits.map(commit), checkStatus: async (_repo, sha) => runs[sha]!,
      });
      const sent: string[] = [];
      await deliver(report, async (f) => { sent.push(`${f.id} ${f.kind}`); }, (next) => { state = structuredClone(next); });
      return { report, sent };
    },
  };
}
const stuckPr = "automerge-stuck:o/r#1", brokenMain = "main-broken:o/r:c1";

for (const [name, undecided] of Object.entries(undecidedRuns)) {
  test(`checks ${name} neither clear a reported failure nor report it again`, async () => {
    const { run } = watch();
    await run({ pr: failed, c1: failed });
    assert.equal((await run({ pr: failed, c1: failed })).sent.length, 2);
    for (let i = 0; i < 3; i++) {
      const { report, sent } = await run({ pr: undecided, c1: undecided });
      assert.deepEqual(report.resolved, []);
      assert.deepEqual(report.findings.map((f) => [f.id, f.undecided]), [[stuckPr, true], [brokenMain, true]]);
      assert.deepEqual(sent, []);
    }
    for (let i = 0; i < 2; i++) assert.deepEqual((await run({ pr: failed, c1: failed })).sent, []);
    // A passing head is definite. The PR then only counts as an unmerged maintenance PR.
    const { report } = await run({ pr: passed, c1: passed });
    assert.deepEqual(report.resolved, [stuckPr, brokenMain]);
    assert.deepEqual(report.findings.map((f) => f.id), ["refresh-stuck:o/r#1"]);
  });
}

test("undecided checks send no reminder, and one that fell due follows the next definite failure", async () => {
  const { run, age } = watch();
  const pending = undecidedRuns["still running"]!;
  await run({ pr: failed, c1: failed });
  await run({ pr: failed, c1: failed });
  for (let week = 0; week < 3; week++) {
    age(DEFAULTS.thresholds.escalateAfterDays);
    const { report, sent } = await run({ pr: pending, c1: pending });
    assert.deepEqual(sent, []);
    assert.deepEqual(report.decisions.map((d) => d.reason), ["undecided", "undecided"]);
  }
  assert.deepEqual((await run({ pr: failed, c1: failed })).sent, [
    `${stuckPr} dependency PR failing (still open)`,
    `${brokenMain} default branch failing after dependency changes (still open)`,
  ]);
  assert.deepEqual((await run({ pr: failed, c1: failed })).sent, []);
  const { report } = await run({ c1: pending, c2: passed, c3: pending }, ["c3", "c2", "c1"], []);
  assert.deepEqual(report.resolved, [stuckPr, brokenMain], "a closed PR and a later passing commit are definite");
});

test("an undecided failure does not hide a new one, and an unreported sighting is not kept", async () => {
  const { run } = watch();
  const pending = undecidedRuns["still running"]!;
  await run({ c1: failed }, ["c1"], []);
  assert.deepEqual((await run({ c1: pending }, ["c1"], [])).report.findings, []);
  await run({ c1: failed }, ["c1"], []);
  assert.equal((await run({ c1: failed }, ["c1"], [])).sent.length, 1);
  await run({ c2: failed, c1: pending }, ["c2", "c1"], []);
  const { report, sent } = await run({ c2: failed, c1: pending }, ["c2", "c1"], []);
  assert.deepEqual(report.findings.map((f) => f.id), [brokenMain, "main-broken:o/r:c2"]);
  assert.deepEqual(sent, ["main-broken:o/r:c2 default branch failing after dependency changes"]);
});
