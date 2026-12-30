import test, { afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The chat-id block from install.sh, run with the same helpers the script defines. */
function chatIdBlock(): string {
  const install = readFileSync(path.join(repoDir, "install.sh"), "utf8");
  const start = install.indexOf("# Resolve the Telegram chat id if it is still AUTO.");
  const end = install.indexOf("# Dry run before scheduling anything.");
  assert.ok(start >= 0 && end > start, "install.sh chat-id block is missing");
  return install.slice(start, end);
}

function mockUpdates(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wd-install-mock-"));
  dirs.push(dir);
  const file = path.join(dir, "mock-updates.mjs");
  writeFileSync(
    file,
    `const original = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).includes("/getUpdates")) {
    return new Response(JSON.stringify({
      ok: true,
      result: [{ message: { chat: { id: 424242 } } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return original(url, opts);
};
`,
  );
  return file;
}

function resolveChatId(secrets: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "wd-install-"));
  dirs.push(dir);
  const secretsPath = path.join(dir, "config.env");
  writeFileSync(secretsPath, secrets);
  const script = `set -euo pipefail
REPO_DIR=${JSON.stringify(repoDir)}
SECRETS=${JSON.stringify(secretsPath)}
say() { printf '  %s\\n' "$*"; }
die() { printf '\\n✗ %s\\n' "$*" >&2; exit 1; }
${chatIdBlock()}
`;
  const childEnv = { ...process.env, ...env };
  delete childEnv.TELEGRAM_BOT_TOKEN;
  delete childEnv.TELEGRAM_CHAT_ID;
  if (env.TELEGRAM_BOT_TOKEN) childEnv.TELEGRAM_BOT_TOKEN = env.TELEGRAM_BOT_TOKEN;
  childEnv.DEP_WATCHDOG_CONFIG_DIR = dir;
  childEnv.NODE_OPTIONS = `--import ${pathToFileURL(mockUpdates()).href}`;
  const result = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: childEnv,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    secrets: readFileSync(secretsPath, "utf8"),
  };
}

describe("install.sh chat id resolution", () => {
  test("rewrites AUTO that has trailing whitespace", () => {
    const result = resolveChatId(
      "TELEGRAM_BOT_TOKEN=mock-token\nTELEGRAM_CHAT_ID=AUTO \nHEALTHCHECKS_PING_URL=https://example.test\n",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /chat id resolved: 424242/);
    assert.match(result.secrets, /^TELEGRAM_CHAT_ID=424242$/m);
    assert.doesNotMatch(result.secrets, /TELEGRAM_CHAT_ID=AUTO/);
  });

  test("rewrites AUTO from a CRLF secrets file", () => {
    const result = resolveChatId(
      "TELEGRAM_BOT_TOKEN=mock-token\r\nTELEGRAM_CHAT_ID=AUTO\r\nHEALTHCHECKS_PING_URL=https://example.test\r\n",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /chat id resolved: 424242/);
    assert.match(result.secrets, /TELEGRAM_CHAT_ID=424242/);
    assert.doesNotMatch(result.secrets, /TELEGRAM_CHAT_ID=AUTO/);
  });

  test("reads TELEGRAM_BOT_TOKEN from the environment", () => {
    const result = resolveChatId(
      "TELEGRAM_CHAT_ID=AUTO\nHEALTHCHECKS_PING_URL=https://example.test\n",
      { TELEGRAM_BOT_TOKEN: "mock-token" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /chat id resolved: 424242/);
    assert.match(result.secrets, /^TELEGRAM_CHAT_ID=424242$/m);
  });

  test("fails cleanly when the bot token is unset", () => {
    const result = resolveChatId(
      "TELEGRAM_CHAT_ID=AUTO\nHEALTHCHECKS_PING_URL=https://example.test\n",
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /TELEGRAM_BOT_TOKEN is unset/);
    assert.doesNotMatch(result.stdout, /chat id resolved/);
    assert.match(result.secrets, /^TELEGRAM_CHAT_ID=AUTO$/m);
  });
});
