import test, { afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as cfg from "./config.ts";

// Each test supplies a private config directory; config resolves its paths when called.
const dirs: string[] = [];

function loadWith(files: Record<string, string>): typeof cfg {
  const dir = mkdtempSync(path.join(tmpdir(), "wd-cfg-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), body);
  }
  process.env.DEP_WATCHDOG_CONFIG_DIR = dir;
  return cfg;
}

afterEach(() => {
  delete process.env.DEP_WATCHDOG_CONFIG_DIR;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("loadSettings", () => {
  test("applies defaults to an empty settings file", () => {
    const m = loadWith({ "config.json": "{}" });
    const s = m.loadSettings();
    assert.deepEqual(s.owners, []);
    assert.deepEqual(s.exclude, []);
    assert.equal(s.workspaceFile, "pnpm-workspace.yaml");
    assert.equal(s.thresholds.securityPrHours, 48);
    assert.equal(s.checks.lockfileRefresh, true);
  });

  test("merges thresholds rather than replacing the whole object", async () => {
    // A user overriding one threshold must not silently lose the others.
    const m = loadWith({
      "config.json": JSON.stringify({
        thresholds: { securityPrHours: 6 },
      }),
    });
    const s = m.loadSettings();
    assert.equal(s.thresholds.securityPrHours, 6);
    assert.equal(s.thresholds.failingPrDays, 7, "untouched default must survive");
  });

  test("merges checks so one can be disabled without listing the rest", () => {
    const m = loadWith({
      "config.json": JSON.stringify({
        checks: { lockfileRefresh: false },
      }),
    });
    const s = m.loadSettings();
    assert.equal(s.checks.lockfileRefresh, false);
    assert.equal(s.checks.securityPrs, true);
  });

  test("refuses to guess a directory when the variable is unset or empty", () => {
    for (const value of [undefined, ""]) {
      if (value === undefined) delete process.env.DEP_WATCHDOG_CONFIG_DIR;
      else process.env.DEP_WATCHDOG_CONFIG_DIR = value;
      assert.throws(() => cfg.loadSettings(), cfg.ConfigDirUnset);
      assert.throws(() => cfg.loadSecrets(), /DEP_WATCHDOG_CONFIG_DIR is not set\. Point it at .*dep-watchdog\./);
    }
  });

  test("explains itself when there is no settings file", () => {
    const m = loadWith({});
    assert.throws(() => m.loadSettings(), /Copy config.example.json/);
  });

  test("rejects a setting it does not know, so a removed one cannot silently stop applying", () => {
    // A hand-kept "repos" list would otherwise look honoured while discovery decides alone.
    for (const removed of [{ repos: ["o/r"] }, { notificationOwners: ["me"] }, { exlcude: ["o/r"] /* a typo */ }]) {
      const m = loadWith({ "config.json": JSON.stringify(removed) });
      assert.throws(() => m.loadSettings(), new RegExp(`unknown settings ${Object.keys(removed)[0]}`));
    }
  });

  test("loads config.example.json, so the example never shows a setting the jobs reject", () => {
    const m = loadWith({ "config.json": readFileSync(new URL("../config.example.json", import.meta.url), "utf8") });
    assert.deepEqual(m.loadSettings().owners, []);
  });

  test("rejects settings that are not an object, and inherited names", () => {
    for (const body of ["[]", "true", "42"]) {
      assert.throws(() => loadWith({ "config.json": body }).loadSettings(), /must hold a JSON object/);
    }
    assert.throws(() => loadWith({ "config.json": '{"constructor":1}' }).loadSettings(), /unknown settings constructor/);
  });

  test("accepts comment keys", () => {
    const m = loadWith({ "config.json": JSON.stringify({ $comment: ["note"], $comment_owners: "x" }) });
    assert.deepEqual(m.loadSettings().owners, []);
  });

  test("rejects unknown keys and non-object values inside nested sections", () => {
    for (const [section, key] of [
      ["thresholds", "securityPRHours"],
      ["checks", "securityPRs"],
      ["recovery", "maxAttempt"],
    ] as const) {
      const m = loadWith({ "config.json": JSON.stringify({ [section]: { [key]: 1 } }) });
      assert.throws(() => m.loadSettings(), new RegExp(`unknown ${section} settings ${key}`));
      const commented = loadWith({ "config.json": JSON.stringify({ [section]: { $comment: "ok" } }) });
      assert.doesNotThrow(() => commented.loadSettings());
    }
    for (const section of ["thresholds", "checks", "recovery", "workspaceFiles"]) {
      for (const value of [null, [], true, "x", 1]) {
        const m = loadWith({ "config.json": JSON.stringify({ [section]: value }) });
        assert.throws(() => m.loadSettings(), new RegExp(`"${section}" must hold a JSON object`));
      }
    }
  });

  test("keeps the owners and repositories to exclude", () => {
    const listed = loadWith({ "config.json": JSON.stringify({ owners: ["me", "my-org"], exclude: ["me/old"] }) });
    assert.deepEqual(listed.loadSettings().owners, ["me", "my-org"]);
    assert.deepEqual(listed.loadSettings().exclude, ["me/old"]);
  });

  test("rejects owners that are not account names", () => {
    for (const owners of ["me", ["me/repo"], [""], [42]]) {
      const m = loadWith({ "config.json": JSON.stringify({ owners }) });
      assert.throws(() => m.loadSettings(), /"owners"/);
    }
  });

  test("rejects repositories to exclude that are not owner/name", () => {
    for (const exclude of ["o/r", ["o"], ["o/r/x"], [" o/r"], [42]]) {
      const m = loadWith({ "config.json": JSON.stringify({ exclude }) });
      assert.throws(() => m.loadSettings(), /"exclude"/);
    }
  });

  test("defaults the repositories to clear entirely to none", () => {
    assert.deepEqual(loadWith({ "config.json": "{}" }).loadSettings().notificationClearAllRepos, []);
    const listed = loadWith({ "config.json": JSON.stringify({ notificationClearAllRepos: ["o/r", "o_x/r.io"] }) });
    assert.deepEqual(listed.loadSettings().notificationClearAllRepos, ["o/r", "o_x/r.io"]);
  });

  test("rejects repositories to clear entirely that are not owner/name", () => {
    for (const notificationClearAllRepos of ["o/r", ["o"], ["o/r/x"], [" o/r"], [42]]) {
      const m = loadWith({ "config.json": JSON.stringify({ notificationClearAllRepos }) });
      assert.throws(() => m.loadSettings(), /notificationClearAllRepos/);
    }
  });

  test("the optional notification rules are off unless set to true, and reject anything but a boolean", () => {
    for (const key of ["notificationClearContributions", "notificationClearElsewhere"] as const) {
      const withValue = (value: unknown) => loadWith({ "config.json": JSON.stringify({ [key]: value }) }).loadSettings();
      assert.equal(loadWith({ "config.json": "{}" }).loadSettings()[key], false);
      assert.equal(withValue(true)[key], true);
      assert.throws(() => withValue("false"), new RegExp(key));
    }
  });

  test("reports the position of malformed JSON", () => {
    const m = loadWith({ "config.json": '{"owners":[' });
    assert.throws(() => m.loadSettings(), /is not valid JSON/);
  });
});

describe("workspaceFileFor", () => {
  test("prefers a per-repo override, falling back to the default", () => {
    const m = loadWith({
      "config.json": JSON.stringify({
        workspaceFiles: { "o/mono": "frontend/pnpm-workspace.yaml" },
      }),
    });
    const s = m.loadSettings();
    assert.equal(m.workspaceFileFor(s, "o/mono"), "frontend/pnpm-workspace.yaml");
    assert.equal(m.workspaceFileFor(s, "o/plain"), "pnpm-workspace.yaml");
  });

  test("matches an override written in another case, as discovery reports GitHub's spelling", () => {
    const m = loadWith({ "config.json": JSON.stringify({ workspaceFiles: { "org/service": "web/pnpm-workspace.yaml" } }) });
    assert.equal(m.workspaceFileFor(m.loadSettings(), "Org/Service"), "web/pnpm-workspace.yaml");
    const both = loadWith({ "config.json": JSON.stringify({ workspaceFiles: { "o/r": "old.yaml", "O/R": "new.yaml" } }) });
    assert.equal(both.workspaceFileFor(both.loadSettings(), "O/R"), "new.yaml", "the exact spelling wins");
  });
});

describe("loadSecrets", () => {
  test("reads keys and ignores comments and blank lines", () => {
    const m = loadWith({
      "config.env": "# a comment\n\nTELEGRAM_BOT_TOKEN=abc\nHEALTHCHECKS_PING_URL=https://x\n",
    });
    const s = m.loadSecrets();
    assert.equal(s.TELEGRAM_BOT_TOKEN, "abc");
  });

  test("refuses to run half-configured", async () => {
    // A watchdog that cannot reach you is worse than none: its silence reads as good news.
    const m = loadWith({
      "config.env": "TELEGRAM_BOT_TOKEN=PLACEHOLDER\nHEALTHCHECKS_PING_URL=PLACEHOLDER\n",
    });
    assert.throws(() => m.loadSecrets(), /Refusing to run half-configured/);
  });

  test("tolerates placeholders when they are not required", () => {
    const m = loadWith({
      "config.env": "TELEGRAM_BOT_TOKEN=PLACEHOLDER\n",
    });
    assert.doesNotThrow(() => m.loadSecrets({ required: false }));
  });

  test("lets the environment override the file", () => {
    const m = loadWith({
      "config.env": "TELEGRAM_BOT_TOKEN=from-file\nHEALTHCHECKS_PING_URL=https://x\n",
    });
    process.env.TELEGRAM_BOT_TOKEN = "from-env";
    try {
      assert.equal(m.loadSecrets().TELEGRAM_BOT_TOKEN, "from-env");
    } finally {
      delete process.env.TELEGRAM_BOT_TOKEN;
    }
  });

  test("treats a missing file as empty rather than throwing", () => {
    const m = loadWith({});
    assert.deepEqual(m.loadSecrets({ required: false }), {});
  });
});


test("recovery requires explicit boolean permission and bounded worker settings", () => {
  const recovery = { ...cfg.DEFAULTS.recovery, enabled: true, watchdogRepo: "o/watchdog", watchdogCheckout: "/opt/watchdog" };
  for (const change of [{ enabled: "false" }, { allowWatchdogMerge: "false" }, { maxAttempts: 0 }, { timeoutMinutes: 241 }, { watchdogCheckout: "relative" }]) {
    const m = loadWith({ "config.json": JSON.stringify({ recovery: { ...recovery, ...change } }) });
    assert.throws(() => m.loadSettings(), /Recovery|Invalid recovery/);
  }
  const m = loadWith({ "config.json": JSON.stringify({ recovery }) });
  assert.equal(m.loadSettings().recovery.allowWatchdogMerge, false);
});

describe("writeJsonAtomic", () => {
  test("creates parent directories and preserves requested indentation", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wd-atomic-"));
    dirs.push(dir);
    const compact = path.join(dir, "nested", "compact.json");
    const spaced = path.join(dir, "nested", "spaced.json");
    cfg.writeJsonAtomic(compact, { a: 1 });
    cfg.writeJsonAtomic(spaced, { a: 1 }, 2);
    assert.equal(readFileSync(compact, "utf8"), '{"a":1}');
    assert.equal(readFileSync(spaced, "utf8"), '{\n  "a": 1\n}');
    assert.deepEqual(readdirSync(path.join(dir, "nested")).sort(), ["compact.json", "spaced.json"]);
  });

  test("removes the temporary file when rename or serialization fails", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wd-atomic-fail-"));
    dirs.push(dir);
    const targetDir = path.join(dir, "occupied.json");
    mkdirSync(targetDir);
    assert.throws(() => cfg.writeJsonAtomic(targetDir, { ok: true }, 2));
    assert.deepEqual(readdirSync(dir), ["occupied.json"]);

    const uncreated = path.join(dir, "not-created", "bad.json");
    assert.throws(() => cfg.writeJsonAtomic(uncreated, { n: 1n }, 2));
    assert.throws(() => cfg.writeJsonAtomic(uncreated, undefined, 2), /not JSON-serializable/);
    assert.equal(existsSync(path.dirname(uncreated)), false);
    assert.deepEqual(readdirSync(dir), ["occupied.json"]);
  });
});
