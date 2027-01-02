import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, realpathSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULTS } from "./config.ts";
import { defaultDeps } from "./checks.ts";
import { inspect } from "./diagnostics.ts";
import { enqueue, incidents, readIncident, saveIncident, rememberRecoverySettings, rememberedRecoverySettings, resolveExecutable, recoveryDirectory, retryIncident, writePrivate } from "./recovery-store.ts";
import { executeCodex, verifyResult, runRecovery, LOCK_STARTUP_GRACE_MS, queueWatchdogFailure, notifyIncident, refreshReview, reconcileIncidents, readRecoverySettings } from "./recovery-runtime.ts";
import { makeIncident, statusMessage, type RecoveryResult } from "./recovery.ts";

const finding = { id: "x", repo: "o/r", kind: "failing", url: "https://github.com/o/r/pull/1" };
const result: RecoveryResult = { category: "repository", outcome: "review", summary: "fixed", prUrls: ["https://github.com/o/r/pull/2"], tests: ["test"], deployedRevision: null, verification: [] };

test("durable queue deduplicates, records unavailable Codex, and preserves private settings", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-store-test-"); const prior = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  try {
    assert.deepEqual(incidents(), []);
    const settings = { ...DEFAULTS.recovery, codexCommand: "/does/not/exist" };
    const incident = enqueue(finding, settings);
    assert.equal(incident.status, "blocked");
    assert.equal(enqueue(finding, settings).key, incident.key);
    assert.equal(incidents().length, 1);
    assert.equal(retryIncident(incident.key).status, "queued");
    assert.throws(() => retryIncident(incident.key), /blocked incident/);
    assert.equal(readIncident("../../config"), null);
    assert.equal(readIncident("missing"), null);
    const enabled = { ...settings, enabled: true };
    rememberRecoverySettings(enabled); assert.deepEqual(rememberedRecoverySettings(), enabled);
    assert.equal(realpathSync(resolveExecutable("node")!), realpathSync(process.execPath));
    assert.equal(resolveExecutable("missing-tool", dir), null);
    incident.status = "resolved"; saveIncident(incident); assert.equal(enqueue(finding, settings).attempts, 0);
  } finally { if (prior === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("redacts a watchdog failure title before saving the incident", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "watchdog-incident-redaction-"));
  const prior = process.env.XDG_STATE_HOME;
  t.after(() => {
    if (prior === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.XDG_STATE_HOME = dir;
  const incident = queueWatchdogFailure(
    new Error("\u001bwatchdog failed https://example.test/private?key=fixture"),
    { ...DEFAULTS.recovery, codexCommand: process.execPath },
  );

  assert.equal(readIncident(incident.key)?.finding.title, "watchdog failed <redacted-url>");
  assert.equal(incident.finding.title, "watchdog failed <redacted-url>");
});

test("a fresh notification retries a blocked output path only when Codex never started work", () => {
  const dir = mkdtempSync("/var/tmp/watchdog-retry-test-");
  const prior = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = dir;
  try {
    const settings = { ...DEFAULTS.recovery, codexCommand: process.execPath };
    const incident = enqueue(finding, settings);
    const root = path.join(recoveryDirectory(), incident.key);
    const logs = path.join(root, incident.createdAt.replaceAll(":", "-"));
    mkdirSync(logs, { recursive: true });
    incident.status = "blocked";
    incident.attempts = 2;
    incident.error = `Codex exited 1; private logs: ${logs}`;
    saveIncident(incident);

    const fresh = { ...finding, sha: "new" };
    assert.equal(enqueue(fresh, settings).status, "blocked", "missing logs prove nothing");
    for (const attempt of [1, 2]) {
      writeFileSync(path.join(logs, `codex-${attempt}.jsonl`), "");
      writeFileSync(path.join(logs, `codex-${attempt}.stderr`),
        `Error: Failed to open last message file "${logs}/result-${attempt}.json": Not a directory (os error 20)\n`);
    }
    const first = path.join(logs, "codex-1.jsonl");
    writeFileSync(first, '{"type":"thread.started"}\n');
    assert.equal(enqueue(fresh, settings).status, "blocked", "an earlier attempt started work");
    writeFileSync(first, "");

    const next = enqueue(fresh, settings);
    assert.equal(next.status, "queued");
    assert.equal(next.finding.sha, "new");
    assert.equal(next.attempts, 0);
    assert.deepEqual(enqueue(fresh, settings), next);
    const history = readdirSync(root).find(name => name.startsWith("history-"))!;
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, history), "utf8")), incident);
  } finally {
    if (prior === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex receives a real output path and non-owner fork instructions through a symlinked state home", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-codex-test-");
  const prior = process.env.XDG_STATE_HOME;
  try {
    const alias = path.join(dir, "alias");
    symlinkSync(dir, alias);
    process.env.XDG_STATE_HOME = alias;
    const executable = path.join(dir, "codex");
    writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const output = process.argv[process.argv.indexOf("--output-last-message") + 1];
const parent = path.dirname(output);
if (parent !== fs.realpathSync(parent)) process.exit(1);
process.stdin.resume();
process.stdin.on("end", () => fs.writeFileSync(output, JSON.stringify(${JSON.stringify(result)})));
`, { mode: 0o700 });
    const settings = { ...DEFAULTS.recovery, codexCommand: executable, workspaceRoot: path.join(dir, "work"), watchdogRepo: "owner/watchdog", watchdogCheckout: path.join(dir, "deployed"), allowWatchdogMerge: true };
    const incident = makeIncident(finding); incident.attempts = 1;
    assert.deepEqual(await executeCodex(incident, settings, async (_c, args) => args.includes("user") ? '{"login":"contributor"}' : '{"owner":{"login":"owner"}}'), result);
    const prompt = readFileSync(path.join(recoveryDirectory(), incident.key, incident.createdAt.replaceAll(":", "-"), "prompt-1.txt"), "utf8");
    assert.match(prompt, /allowWatchdogMerge=false/); assert.match(prompt, /FORK/); assert.match(prompt, /FIRST redeploy/);
    await assert.rejects(executeCodex(incident, { ...settings, codexCommand: "/missing" }), /unavailable/);
  } finally { if (prior === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("a timed-out Codex result is rejected even when shutdown exits successfully", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-timeout-test-"); const prior = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  try {
    const executable = path.join(dir, "codex");
    writeFileSync(executable, `#!${process.execPath}\nconst fs=require('node:fs');process.stdin.resume();process.on('SIGTERM',()=>{fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message')+1],JSON.stringify(${JSON.stringify(result)}));process.exit(0);});setInterval(()=>{},1000);`, { mode: 0o700 });
    const settings = { ...DEFAULTS.recovery, codexCommand: executable, timeoutMinutes: 0.02, workspaceRoot: path.join(dir, "work") };
    const incident = makeIncident(finding); incident.attempts = 1;
    await assert.rejects(executeCodex(incident, settings, async (_c, args) => args.includes("user") ? '{"login":"o"}' : '{"owner":{"login":"o"}}'), /exceeded its 0.02-minute deadline; private logs:/);
    const output = path.join(recoveryDirectory(), incident.key, incident.createdAt.replaceAll(":", "-"), "result-1.json");
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), result);
    assert.equal(incident.pid, undefined);
  } finally { if (prior === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("verifyResult compares pull request repository URLs case-insensitively", async () => {
  const settings = { ...DEFAULTS.recovery, watchdogRepo: "MyOrg/Watchdog", watchdogCheckout: "/opt/watchdog", allowWatchdogMerge: true };
  await verifyResult(
    makeIncident({ ...finding, repo: "MyOrg/MyRepo" }),
    { ...result, prUrls: ["https://github.com/myorg/myrepo/pull/2"] },
    settings,
    async () => '{"state":"OPEN","statusCheckRollup":[]}',
  );
  await assert.rejects(
    verifyResult(
      makeIncident({ ...finding, repo: "MyOrg/MyRepo" }),
      { ...result, prUrls: ["https://github.com/otherorg/myrepo/pull/2"] },
      settings,
      async () => '{"state":"OPEN","statusCheckRollup":[]}',
    ),
    /wrong repository/,
  );
});

test("verification checks PR destination, state, CI, and fresh deployed scans", async () => {
  const incident = makeIncident(finding);
  const settings = { ...DEFAULTS.recovery, watchdogRepo: "o/watchdog", watchdogCheckout: "/opt/watchdog", allowWatchdogMerge: true };
  await verifyResult(incident, result, settings, async () => '{"state":"OPEN","statusCheckRollup":[]}');
  await assert.rejects(verifyResult(incident, { ...result, prUrls: ["https://github.com/wrong/repo/pull/2"] }, settings), /wrong repository/);
  await assert.rejects(verifyResult(incident, result, settings, async () => '{"state":"CLOSED","statusCheckRollup":[]}'), /not open/);
  await assert.rejects(verifyResult(incident, result, settings, async () => '{"state":"OPEN","statusCheckRollup":[{"conclusion":"FAILURE"}]}'), /failed checks/);
  const fixed: RecoveryResult = { ...result, category: "watchdog", outcome: "fixed", prUrls: ["https://github.com/o/watchdog/pull/2"], deployedRevision: "abc", verification: ["scan"] };
  await assert.rejects(verifyResult(incident, fixed, settings, async () => "other"), /revision/);
  await assert.rejects(verifyResult(incident, fixed, settings, async (_c, args) => args[0] === "rev-parse" ? "abc" : "dirty"), /uncommitted/);
  const scan = async (c: string, args: string[]) => {
    if (c === "git") return args[0] === "rev-parse" ? "abc" : "";
    if (c === "busctl") return args.includes("GetUnit") ? '{"data":["/unit/watchdog"]}'
      : '{"data":[["/usr/bin/env",["/usr/bin/env","node","/opt/watchdog/src/cli-watchdog.ts"]]]}';
    if (c === "gh") return args.includes("user") ? '{"login":"o"}' : args[0] === "api" ? '{"owner":{"login":"o"}}' : '{"state":"MERGED","isCrossRepository":false,"mergeCommit":{"oid":"abc"}}';
    return '{"complete":true,"findings":[]}';
  };
  await verifyResult(incident, fixed, settings, scan, (file) => file);
  await assert.rejects(verifyResult(incident, { ...result, outcome: "resolved", verification: ["scan"] }, settings, async () => '{"complete":false,"findings":[]}'), /Independent/);
});

test("deployment verification accepts a service path through a symlink to the checkout", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-deployment-test-");
  try {
    const checkout = path.join(dir, "checkout with spaces");
    const alias = path.join(dir, "alias");
    mkdirSync(path.join(checkout, "src"), { recursive: true });
    writeFileSync(path.join(checkout, "src/cli-watchdog.ts"), "");
    symlinkSync(checkout, alias);
    const settings = { ...DEFAULTS.recovery, watchdogRepo: "o/watchdog", watchdogCheckout: checkout, allowWatchdogMerge: true };
    const fixed: RecoveryResult = { ...result, category: "watchdog", outcome: "fixed", prUrls: ["https://github.com/o/watchdog/pull/2"], deployedRevision: "abc", verification: ["scan"] };
    let scanned = false;
    let argv = ["/usr/bin/env", "node", path.join(alias, "src/cli-watchdog.ts")];
    let extraCommands: unknown[] = [];
    const run = async (cmd: string, args: string[]) => {
      if (cmd === "git") return args[0] === "rev-parse" ? "abc" : "";
      if (cmd === "busctl") return args.includes("GetUnit")
        ? JSON.stringify({ type: "o", data: ["/unit/watchdog"] })
        : JSON.stringify({ type: "a(sasbttttuii)", data: [["/usr/bin/env", argv, false, 0, 0, 0, 0, 0, 0, 0], ...extraCommands] });
      if (cmd === "gh") return args.includes("user") ? '{"login":"o"}' : args[0] === "api" ? '{"owner":{"login":"o"}}' : '{"state":"MERGED","isCrossRepository":false,"mergeCommit":{"oid":"abc"}}';
      assert.equal(cmd, process.execPath);
      assert.deepEqual(args, [path.join(checkout, "src/cli-watchdog.ts"), "--json"]);
      scanned = true;
      return '{"complete":true,"findings":[]}';
    };
    await verifyResult(makeIncident(finding), fixed, settings, run);
    assert.ok(scanned, "accepting the service path still requires a fresh scan");
    const other = path.join(dir, "other", "src/cli-watchdog.ts");
    mkdirSync(path.dirname(other), { recursive: true });
    writeFileSync(other, "");
    for (const invalid of [
      ["/usr/bin/env", "node", other],
      ["/usr/bin/env", "node", other, path.join(alias, "src/cli-watchdog.ts")],
      ["/usr/bin/env", "echo", path.join(alias, "src/cli-watchdog.ts")],
    ]) {
      scanned = false;
      argv = invalid;
      await assert.rejects(verifyResult(makeIncident(finding), fixed, settings, run), /does not run the claimed checkout/);
      assert.equal(scanned, false);
    }
    argv = ["/usr/bin/env", "node", path.join(alias, "src/cli-watchdog.ts")];
    extraCommands = [["/usr/bin/true", ["/usr/bin/true"]]];
    await assert.rejects(verifyResult(makeIncident(finding), fixed, settings, run), /does not run the claimed checkout/);
    extraCommands = [];
    rmSync(path.join(checkout, "src/cli-watchdog.ts"));
    await assert.rejects(verifyResult(makeIncident(finding), fixed, settings, run), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("worker serializes jobs and recovers an interrupted investigation", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-worker-test-"); const prior = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  try {
    const settings = { ...DEFAULTS.recovery, enabled: true };
    const io = { save: saveIncident, notify: async () => {}, execute: async () => result, verify: async () => {} };
    const incident = makeIncident(finding); incident.status = "investigating"; saveIncident(incident);
    await runRecovery({ settings, io });
    assert.equal(readIncident(incident.key)!.status, "review");
    const interrupted = makeIncident({ ...finding, id: "interrupted" });
    interrupted.status = "investigating"; interrupted.attempts = settings.maxAttempts; saveIncident(interrupted);
    await runRecovery({ settings, io });
    assert.equal(readIncident(interrupted.key)!.status, "blocked");
    assert.ok(readIncident(interrupted.key)!.error!.includes(path.join(recoveryDirectory(), interrupted.key)));
    await runRecovery({ settings: { ...settings, enabled: false } });
    const lock = path.join(recoveryDirectory(), "worker.lock");
    mkdirSync(lock); writeFileSync(path.join(lock, "pid"), String(process.pid));
    await runRecovery({ settings });
    rmSync(lock, { recursive: true });
    const stranded = makeIncident({ ...finding, id: "stranded" }); stranded.status = "queued"; saveIncident(stranded);
    mkdirSync(lock); writeFileSync(path.join(lock, "pid"), "");
    await runRecovery({ settings, io });
    assert.equal(readIncident(stranded.key)!.status, "queued", "a fresh lock may belong to a worker that has not written its pid yet");
    const stale = new Date(Date.now() - 2 * LOCK_STARTUP_GRACE_MS); utimesSync(lock, stale, stale);
    await runRecovery({ settings, io });
    assert.equal(readIncident(stranded.key)!.status, "review");
  } finally { if (prior === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("--watchdog-failure and --retry queue work for the timer's worker instead of running one", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-flags-test-"); const prior = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  const argv = process.argv;
  try {
    // Any executable will do: without one, enqueue blocks the incident instead of queueing it.
    const settings = { ...DEFAULTS.recovery, enabled: true, codexCommand: process.execPath };
    const io = { save: saveIncident, notify: async () => {}, execute: async () => {}, verify: async () => {} };
    process.argv = [...argv, "--watchdog-failure"];
    await runRecovery({ settings, io });
    const queued = incidents().find((i) => i.finding.id === `watchdog-failure:${settings.watchdogRepo}`)!;
    assert.deepEqual([queued.status, queued.attempts], ["queued", 0]);
    const blocked = readIncident(queued.key)!; blocked.status = "blocked"; saveIncident(blocked);
    process.argv = [...argv, "--retry", queued.key];
    await runRecovery({ settings, io });
    const retried = readIncident(queued.key)!;
    // A worker would have counted an attempt and moved the incident on from "queued".
    assert.deepEqual([retried.status, retried.attempts], ["queued", 0]);
  } finally { process.argv = argv; if (prior === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("terminal notifications are retried once without exposing secrets and fallback settings survive invalid config", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-notify-test-");
  const names = ["XDG_STATE_HOME", "DEP_WATCHDOG_CONFIG_DIR", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "HEALTHCHECKS_PING_URL"];
  const before = Object.fromEntries(names.map((n) => [n, process.env[n]])); const oldFetch = globalThis.fetch;
  process.env.XDG_STATE_HOME = dir; process.env.DEP_WATCHDOG_CONFIG_DIR = path.join(dir, "config");
  process.env.TELEGRAM_BOT_TOKEN = "test-token"; process.env.TELEGRAM_CHAT_ID = "test-chat"; process.env.HEALTHCHECKS_PING_URL = "https://example.test";
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return { ok: true }; }) as unknown as typeof fetch;
  try {
    const incident = makeIncident(finding); incident.status = "blocked"; saveIncident(incident);
    await notifyIncident(incident); await notifyIncident(incident); assert.equal(calls, 1);
    rememberRecoverySettings(DEFAULTS.recovery);
    await runRecovery();
    mkdirSync(path.join(dir, "config"));
    writeFileSync(path.join(dir, "config", "config.json"), JSON.stringify({ repos: ["o/r"] }));
    await runRecovery();
    writeFileSync(path.join(dir, "config", "config.json"), "{");
    await runRecovery();
  } finally {
    globalThis.fetch = oldFetch;
    for (const n of names) { if (before[n] === undefined) delete process.env[n]; else process.env[n] = before[n]; }
    rmSync(dir, { recursive: true, force: true });
  }
});


test("contributors must deploy locally and submit a fork PR; owners must deploy the merged revision", async () => {
  const incident = makeIncident(finding);
  const settings = { ...DEFAULTS.recovery, watchdogRepo: "o/watchdog", watchdogCheckout: "/opt/watchdog", allowWatchdogMerge: true };
  const repair: RecoveryResult = { ...result, category: "watchdog", prUrls: ["https://github.com/o/watchdog/pull/3"], deployedRevision: "abc", verification: ["locally deployed"] };
  const pr = { state: "OPEN", headRepositoryOwner: { login: "contributor" }, isCrossRepository: true, headRefOid: "abc", statusCheckRollup: [] };
  const runner = (patch = {}, start = "/opt/watchdog/src/cli-watchdog.ts") => async (c: string, args: string[]) => {
    if (c === "git") return args[0] === "rev-parse" ? "abc" : "";
    if (c === "busctl") return args.includes("GetUnit") ? '{"data":["/unit/watchdog"]}'
      : JSON.stringify({ data: [["/usr/bin/env", ["/usr/bin/env", "node", start]]] });
    if (c === "gh") return args.includes("user") ? '{"login":"contributor"}' : args[0] === "api" ? '{"owner":{"login":"o"}}' : JSON.stringify({ ...pr, ...patch });
    return '{"complete":true,"findings":[]}';
  };
  await verifyResult(incident, repair, settings, runner(), (file) => file);
  await assert.rejects(verifyResult(incident, repair, settings, runner({ headRefOid: "older-commit" }), (file) => file), /exact locally verified/);
  await assert.rejects(verifyResult(incident, repair, settings, runner({ isCrossRepository: false }), (file) => file), /fork/);
  await assert.rejects(verifyResult(incident, repair, settings, runner({}, "/other/checkout"), (file) => file), /Installed/);
  await assert.rejects(verifyResult(incident, { ...repair, outcome: "fixed" }, settings, runner(), (file) => file), /Only the authorized/);
  await assert.rejects(verifyResult(incident, { ...repair, deployedRevision: null }, settings, runner(), (file) => file), /deployment evidence/);
});


test("review status follows subsequent CI failures and independently checks merged repairs", async () => {
  const incident = makeIncident(finding); incident.status = "review"; incident.result = { ...result }; incident.attempts = 1;
  await refreshReview(incident, DEFAULTS.recovery, async () => '{"state":"OPEN","statusCheckRollup":[{"conclusion":"FAILURE"}]}');
  assert.equal(incident.status, "queued");
  incident.status = "review"; incident.result = { ...result }; incident.attempts = 2;
  await refreshReview(incident, DEFAULTS.recovery, async () => '{"state":"OPEN","statusCheckRollup":[{"conclusion":"FAILURE"}]}');
  assert.equal(incident.status, "blocked");
  incident.status = "review"; incident.result = { ...result };
  await refreshReview(incident, DEFAULTS.recovery, async (c) => c === "gh" ? '{"state":"MERGED","statusCheckRollup":[]}' : '{"complete":true,"findings":[]}');
  assert.equal(incident.status, "resolved");
  incident.status = "review";
  await refreshReview(incident, DEFAULTS.recovery, async (c) => c === "gh" ? '{"state":"CLOSED","statusCheckRollup":[]}' : '{"complete":false,"findings":[]}');
  assert.equal(incident.status, "blocked");
});

test("a delayed reminder preserves a newer worker result and redacts failed deliveries", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "watchdog-delivery-test-"));
  const names = ["XDG_STATE_HOME", "DEP_WATCHDOG_CONFIG_DIR", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "HEALTHCHECKS_PING_URL"];
  const before = Object.fromEntries(names.map((n) => [n, process.env[n]])); const oldFetch = globalThis.fetch;
  process.env.XDG_STATE_HOME = dir; process.env.DEP_WATCHDOG_CONFIG_DIR = path.join(dir, "config");
  process.env.TELEGRAM_BOT_TOKEN = "test-token"; process.env.TELEGRAM_CHAT_ID = "test-chat"; process.env.HEALTHCHECKS_PING_URL = "https://example.test";
  try {
    const stale = makeIncident(finding); saveIncident(stale);
    const latest = { ...stale, status: "review" as const, result, attempts: 1 }; saveIncident(latest);
    globalThis.fetch = (async () => ({ ok: true })) as unknown as typeof fetch;
    await notifyIncident(stale, true);
    assert.equal(readIncident(stale.key)!.status, "review");
    assert.deepEqual(readIncident(stale.key)!.result, result);
    assert.equal(readIncident(stale.key)!.notifiedStatus, "queued");
    globalThis.fetch = async () => { throw new Error("\u001btelegram unavailable https://example.test/private?key=fixture"); };
    await assert.rejects(notifyIncident(latest), /telegram unavailable/);
    const delivery = JSON.parse(readFileSync(path.join(recoveryDirectory(), `${stale.key}.delivery.json`), "utf8"));
    assert.equal(delivery.error, "telegram unavailable <redacted-url>");
    assert.equal(latest.notificationError, "telegram unavailable <redacted-url>");
    assert.equal(readIncident(stale.key)!.notificationError, "telegram unavailable <redacted-url>");
    assert.equal(readIncident(stale.key)!.notifiedStatus, "queued");
    globalThis.fetch = (async () => ({ ok: true })) as unknown as typeof fetch;
    await notifyIncident(latest);
    assert.equal(readIncident(stale.key)!.notifiedStatus, "review");
    assert.equal(readIncident(stale.key)!.notificationError, undefined);
  } finally {
    globalThis.fetch = oldFetch;
    for (const n of names) { if (before[n] === undefined) delete process.env[n]; else process.env[n] = before[n]; }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a complete run resolves incidents whose findings are gone and leaves the rest alone", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-reconcile-test-"); const prior = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  try {
    const blocked = makeIncident({ ...finding, id: "blocked-gone" }); blocked.status = "blocked"; blocked.error = "gave up";
    blocked.result = { ...result, outcome: "blocked", verification: ["earlier evidence"] }; saveIncident(blocked);
    const queued = makeIncident({ ...finding, id: "queued-gone" }); saveIncident(queued);
    const review = makeIncident({ ...finding, id: "review-present" }); review.status = "review"; review.result = { ...result }; saveIncident(review);
    const active = makeIncident({ ...finding, id: "investigating-gone" }); active.status = "investigating"; saveIncident(active);
    const notified: string[] = [];
    const notify = async (incident: typeof blocked): Promise<void> => { notified.push(incident.finding.id); if (incident.finding.id === "queued-gone") throw new Error("telegram down https://secret.example/token"); };
    await reconcileIncidents({ complete: false, findings: [] }, notify);
    assert.equal(readIncident(blocked.key)!.status, "blocked", "an incomplete run proves nothing");
    assert.deepEqual(notified, []);
    await reconcileIncidents({ complete: true, findings: [{ ...finding, id: "review-present" }] }, notify);
    const settled = readIncident(blocked.key)!;
    assert.equal(settled.status, "resolved");
    assert.equal(settled.error, undefined);
    assert.equal(settled.result!.outcome, "resolved");
    assert.match(settled.result!.summary, /no longer reports this finding; the incident was blocked/);
    assert.deepEqual(settled.result!.prUrls, result.prUrls, "the PR link survives for the operator");
    assert.deepEqual(settled.result!.verification, ["earlier evidence", "A complete watchdog run no longer reports this finding."]);
    assert.equal(readIncident(queued.key)!.status, "resolved");
    assert.equal(readIncident(queued.key)!.result!.category, "repository");
    assert.equal(readIncident(review.key)!.status, "review");
    assert.equal(readIncident(active.key)!.status, "investigating", "a running worker owns its incident");
    assert.deepEqual(notified.sort(), ["blocked-gone", "queued-gone"]);
  } finally { if (prior === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("undecided checks neither resolve an incident nor start another investigation", async () => {
  const dir = mkdtempSync("/var/tmp/watchdog-undecided-test-"); const prior = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  try {
    const id = "main-broken:o/r:c1";
    const settings = { ...DEFAULTS, checks: { ...DEFAULTS.checks, securityPrs: false, failingPrs: false, lockfileRefresh: false, staleExclusions: false } };
    const scan = (conclusion: string | null) => inspect(settings, { owners: ["o"], repos: ["o/r"], excluded: [] }, { seen: { [id]: { first: 1, notified: Date.now() } } }, {
      ...defaultDeps, gh: async <T>() => ({ default_branch: "main" }) as T, checkStatus: async () => [{ name: "ci", conclusion }],
      recentCommits: async () => [{ sha: "c1", message: "chore(deps): x", author: "renovate[bot]", date: "2026-01-01T00:00:00Z", url: "u" }],
    });
    const notified: string[] = [];
    const notify = async (incident: { status: string }): Promise<void> => { notified.push(incident.status); };
    const incident = makeIncident({ ...finding, id }); incident.status = "review"; incident.result = { ...result }; incident.attempts = 1; saveIncident(incident);
    let scans = 0;
    const merged = (conclusion: string | null) => async (c: string): Promise<string> => {
      if (c === "gh") return '{"state":"MERGED","statusCheckRollup":[]}';
      scans++; return JSON.stringify(await scan(conclusion));
    };

    await reconcileIncidents(await scan(null), notify);
    const waiting = readIncident(incident.key)!;
    for (let i = 0; i < 2; i++) await refreshReview(waiting, DEFAULTS.recovery, merged(null));
    saveIncident(waiting);
    await reconcileIncidents(await scan(null), notify);
    assert.equal(readIncident(incident.key)!.status, "review");
    assert.equal(readIncident(incident.key)!.attempts, 1);
    assert.equal(scans, 1, "the worker must not scan again every minute while it waits");
    assert.deepEqual(notified, []);

    await reconcileIncidents(await scan("failure"), notify);
    const failedAgain = readIncident(incident.key)!;
    assert.equal(failedAgain.status, "blocked", "a definite failure is not hidden");
    assert.match(statusMessage(failedAgain), /could not complete the repair[^]*still reports the incident/);
    await reconcileIncidents(await scan("success"), notify);
    assert.equal(readIncident(incident.key)!.status, "resolved");
    assert.deepEqual(notified, ["resolved"]);
  } finally { if (prior === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior; rmSync(dir, { recursive: true, force: true }); }
});

test("a private write that cannot land removes its temporary file", () => {
  const dir = mkdtempSync("/var/tmp/watchdog-write-test-");
  try {
    const target = path.join(dir, "incident.json");
    mkdirSync(target); writeFileSync(path.join(target, "child"), "occupied");
    assert.throws(() => writePrivate(target, { any: "value" }));
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cli-recovery.ts prints redacted errors without URLs or control bytes and --status prints []", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "watchdog-cli-recovery-test-"));
  const stateDir = path.join(dir, "state");
  const configDir = path.join(dir, "config");
  mkdirSync(stateDir);
  mkdirSync(configDir);
  const cliPath = path.resolve(import.meta.dirname, "cli-recovery.ts");
  const env = {
    ...process.env,
    XDG_STATE_HOME: stateDir,
    DEP_WATCHDOG_CONFIG_DIR: configDir,
    TELEGRAM_BOT_TOKEN: "fixture-token",
    TELEGRAM_CHAT_ID: "1",
    HEALTHCHECKS_PING_URL: "https://example.test",
  };
  const prior = process.env.XDG_STATE_HOME;
  try {
    const emptyStatus = spawnSync(process.execPath, [cliPath, "--status"], { env, encoding: "utf8" });
    assert.equal(emptyStatus.status, 0);
    assert.equal(emptyStatus.stdout.trim(), "[]");

    process.env.XDG_STATE_HOME = stateDir;
    rememberRecoverySettings({ ...DEFAULTS.recovery, enabled: true });
    const incident = makeIncident(finding);
    incident.status = "blocked";
    saveIncident(incident);

    const stubPath = path.join(dir, "stub.mjs");
    writeFileSync(
      stubPath,
      'globalThis.fetch = async () => { throw new Error("https://api.example.test/botFIXTURE/sendMessage\\u001b[31m down"); };\n',
    );
    const failed = spawnSync(process.execPath, ["--import", pathToFileURL(stubPath).href, cliPath], {
      env,
      encoding: "utf8",
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /<redacted-url>/);
    assert.doesNotMatch(failed.stderr, /https?:\/\/api\.example\.test/);
    assert.doesNotMatch(failed.stderr, /botFIXTURE/);
    assert.ok(!failed.stderr.includes("\u001b"), "stderr must not contain raw escape bytes");
  } finally {
    if (prior === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveExecutable ignores directories and finds a real executable later on PATH", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "watchdog-exec-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const firstBin = path.join(dir, "first");
  const secondBin = path.join(dir, "second");
  const fakeDir = path.join(firstBin, "codex");
  const realExec = path.join(secondBin, "codex");
  mkdirSync(fakeDir, { recursive: true });
  mkdirSync(secondBin, { recursive: true });
  writeFileSync(realExec, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  assert.equal(resolveExecutable(fakeDir), null);
  assert.equal(resolveExecutable("codex", firstBin), null);
  assert.equal(resolveExecutable("codex", `${firstBin}${path.delimiter}${secondBin}`), realExec);
});

test("rememberRecoverySettings skips creating disabled state and skips unchanged rewrites", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "watchdog-recovery-settings-"));
  const prior = process.env.XDG_STATE_HOME;
  const priorConfig = process.env.DEP_WATCHDOG_CONFIG_DIR;
  process.env.XDG_STATE_HOME = path.join(dir, "state");
  process.env.DEP_WATCHDOG_CONFIG_DIR = path.join(dir, "config");
  t.after(() => {
    if (prior === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prior;
    if (priorConfig === undefined) delete process.env.DEP_WATCHDOG_CONFIG_DIR;
    else process.env.DEP_WATCHDOG_CONFIG_DIR = priorConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  const file = path.join(recoveryDirectory(), "settings.json");
  const disabled = { ...DEFAULTS.recovery, enabled: false };
  const enabled = { ...DEFAULTS.recovery, enabled: true };

  // Disabled with no existing file does not create recovery/ or settings.json.
  rememberRecoverySettings(disabled);
  assert.equal(existsSync(recoveryDirectory()), false);
  assert.equal(existsSync(file), false);

  // Enabling creates the file; repeating identical settings skips rewriting it.
  rememberRecoverySettings(enabled);
  assert.deepEqual(rememberedRecoverySettings(), enabled);
  const sentinel = new Date("2025-01-01T00:00:00.000Z");
  utimesSync(file, sentinel, sentinel);
  rememberRecoverySettings(enabled);
  assert.equal(statSync(file).mtimeMs, sentinel.getTime());

  // Turning recovery off when enabled was previously recorded still writes the update.
  rememberRecoverySettings(disabled);
  assert.deepEqual(rememberedRecoverySettings(), disabled);

  // Malformed config fallback still uses the last remembered enabled settings.
  rememberRecoverySettings(enabled);
  mkdirSync(path.join(dir, "config"), { recursive: true });
  writeFileSync(path.join(dir, "config", "config.json"), "{");
  assert.deepEqual(readRecoverySettings(), enabled);
});

test("refreshReview handles lowercase states, avoids no-op saves, and runRecovery isolates failures", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "watchdog-refresh-isolate-"));
  const prior = process.env.XDG_STATE_HOME;
  const priorExitCode = process.exitCode;
  process.env.XDG_STATE_HOME = dir;
  t.after(() => {
    process.exitCode = priorExitCode;
    if (prior === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prior;
    rmSync(dir, { recursive: true, force: true });
  });

  // Lowercase check state is recognized as a failure.
  const lower = makeIncident({ ...finding, id: "lower" });
  lower.status = "review";
  lower.result = { ...result };
  lower.attempts = 1;
  await refreshReview(lower, DEFAULTS.recovery, async () => '{"state":"OPEN","statusCheckRollup":[{"state":"failure"}]}');
  assert.equal(lower.status, "queued");

  // One failing incident in runRecovery does not stop a subsequent queued incident.
  // The worker follows directory order, so the first incident it will read is the one that fails.
  for (const id of ["one", "two"]) saveIncident(makeIncident({ ...finding, id }));
  const [failing, queued] = incidents();
  assert.ok(failing && queued);
  failing.status = "blocked";
  failing.error = "blocked";
  saveIncident(failing);

  let processed = 0;
  await runRecovery(
    {
      settings: { ...DEFAULTS.recovery, enabled: true },
      io: {
        save: saveIncident,
        notify: async (inc) => {
          if (inc.key === failing.key) throw new Error("notify boom");
        },
        execute: async () => {
          processed++;
          return { ...result, outcome: "blocked", summary: "done" };
        },
        verify: async () => {},
      },
    },
    [],
  );
  assert.equal(processed, 1);
  assert.equal(process.exitCode, 1);
  process.exitCode = priorExitCode;

  // No-op refreshReview in runRecovery leaves incident.updatedAt untouched.
  rmSync(recoveryDirectory(), { recursive: true, force: true });
  const passing = makeIncident({ ...finding, id: "passing-review" });
  passing.status = "review";
  passing.result = { ...result };
  passing.notifiedStatus = "review"; // Already reported, so the run sends nothing.
  saveIncident(passing);
  const originalUpdatedAt = readIncident(passing.key)!.updatedAt;
  let refreshed = 0;
  await new Promise((r) => setTimeout(r, 20));
  await runRecovery(
    {
      settings: { ...DEFAULTS.recovery, enabled: true },
      refresh: async (inc, s) => {
        refreshed++;
        await refreshReview(inc, s, async () => '{"state":"OPEN","statusCheckRollup":[{"conclusion":"SUCCESS"}]}');
      },
    },
    [],
  );
  assert.equal(refreshed, 1);
  assert.equal(readIncident(passing.key)!.updatedAt, originalUpdatedAt);
});
