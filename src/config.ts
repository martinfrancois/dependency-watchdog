import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Secrets, Settings } from "./types.ts";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Paths are resolved per call rather than at import time.
 *
 * Reading the environment once at import would mean a test could only change it by re-importing
 * the module under a cache-busting URL, which works but makes every call look uncovered, because
 * coverage is attributed per module URL. Resolving lazily keeps the module a single instance and
 * lets a caller point it somewhere else between calls.
 */
export function configDir(): string {
  const dir = process.env.DEP_WATCHDOG_CONFIG_DIR;
  if (dir) return dir;
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
  throw new ConfigDirUnset(
    `DEP_WATCHDOG_CONFIG_DIR is not set. Point it at the directory holding config.json and ` +
      `config.env, for example ${path.join(xdgConfig, "dep-watchdog")}.`,
  );
}

export class ConfigDirUnset extends Error {}

export function secretsPath(): string {
  return path.join(configDir(), "config.env");
}

export function settingsPath(): string {
  return path.join(configDir(), "config.json");
}

export function statePath(): string {
  const xdgState =
    process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  return path.join(xdgState, "dep-watchdog", "state.json");
}

/**
 * Defaults for everything that is not a secret.
 *
 * Chosen so that a first run is useful without tuning, and so that each threshold answers "would
 * you act on this?" with yes. Raising them is safe; lowering them is how a notification channel
 * becomes something you swipe away.
 */
export const DEFAULTS: Settings = {
  /**
   * Accounts, users or organisations, whose repositories are watched and whose notification
   * threads the sweep clears. Empty means the account gh is logged in as.
   */
  owners: [],
  /** Repositories, as "owner/name", not to watch although they have a Renovate configuration. */
  exclude: [],
  recovery: {
    enabled: false, codexCommand: "codex", watchdogRepo: "", watchdogCheckout: "",
    workspaceRoot: "/var/tmp/dep-watchdog-recovery", timeoutMinutes: 90, maxAttempts: 2,
    allowWatchdogMerge: false,
  },
  /**
   * Path to the file holding the release-age exclusions, relative to the repo root. Per-repo
   * overrides below. A path ending in pyproject.toml means uv's exclude-newer-package table,
   * anything else pnpm's minimumReleaseAgeExclude.
   */
  workspaceFile: "pnpm-workspace.yaml",
  workspaceFiles: {},
  /**
   * The uv the prune runs to validate an edited pyproject.toml. Use an absolute path if uv
   * is outside the prune service's PATH.
   */
  uvCommand: "uv",
  /** Identity for commits the prune makes. Must be set before the prune will push. */
  commitName: null,
  commitEmail: null,
  /** Legacy default-branch fallback for direct check callers. Inspection reads repository metadata. */
  defaultBranch: "main",
  thresholds: {
    /** Hours a security pull request may stay open before it is worth interrupting you. */
    securityPrHours: 48,
    /** Days a dependency pull request may keep failing before it is worth interrupting you. */
    failingPrDays: 7,
    /** Days an open maintenance PR may wait before it is reported. */
    noRefreshDays: 15,
    /** Days a version must be published before the cooldown lets it in. */
    cooldownDays: 7,
    /** Days before an unresolved problem is raised again rather than staying silent. */
    escalateAfterDays: 7,
    /** Allow the weekly prune to run after an exclusion first matures. */
    exclusionGraceDays: 7,
  },
  /** Labels Renovate puts on security pull requests. Any match counts. */
  securityLabels: ["security"],
  /**
   * Repositories, as "owner/name", in which the notification sweep clears every thread, mentions
   * and review requests included. The sweep ignores one outside the owners.
   */
  notificationClearAllRepos: [],
  /**
   * Whether the notification sweep clears activity from contributors in the owners' public
   * repositories. Only for owners whose own automation answers claims and reviews pull requests.
   */
  notificationClearContributions: false,
  /**
   * Whether the notification sweep clears pull requests the reader opened in other people's public
   * repositories, while nobody there needs anything from the reader.
   */
  notificationClearElsewhere: false,
  /**
   * Which checks to run.
   *
   * Disabled checks appear explicitly in the diagnostic report.
   */
  checks: {
    securityPrs: true,
    failingPrs: true,
    lockfileRefresh: true,
    staleExclusions: true,
    defaultBranchBroken: true,
  },
};

function readJsonIfPresent(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
}

const REPO_NAME = /^[^/\s]+\/[^/\s]+$/;
const isRepoList = (value: unknown) =>
  Array.isArray(value) && value.every((r) => typeof r === "string" && REPO_NAME.test(r));
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Non-secret settings: whose repositories to watch, thresholds, commit identity.
 *
 * The repositories themselves are discovered on every run (see discovery.ts), so a new repository
 * is covered as soon as it has a Renovate configuration. A key this version does not know is an
 * error rather than ignored, so a setting that was renamed or removed cannot silently stop
 * applying. Keys starting with "$" are comments.
 */
export function loadSettings(): Settings {
  const file = settingsPath();
  const user = readJsonIfPresent(file) as Partial<Settings> | null;
  if (user === null) {
    throw new Error(`No settings at ${file}. Copy config.example.json there.`);
  }
  if (typeof user !== "object" || Array.isArray(user)) throw new Error(`${file} must hold a JSON object`);
  const unknown = Object.keys(user).filter((key) => !key.startsWith("$") && !Object.hasOwn(DEFAULTS, key));
  if (unknown.length) {
    throw new Error(`${file}: unknown settings ${unknown.join(", ")}; see config.example.json`);
  }
  for (const section of ["thresholds", "checks", "recovery", "workspaceFiles"] as const) {
    if (!Object.hasOwn(user, section)) continue;
    const raw: unknown = user[section];
    if (!isPlainObject(raw)) {
      throw new Error(`${file}: "${section}" must hold a JSON object`);
    }
    if (section !== "workspaceFiles") {
      const bad = Object.keys(raw).filter((key) => !key.startsWith("$") && !Object.hasOwn(DEFAULTS[section], key));
      if (bad.length) {
        throw new Error(`${file}: unknown ${section} settings ${bad.join(", ")}; see config.example.json`);
      }
    }
  }

  const settings = {
    ...DEFAULTS,
    ...user,
    thresholds: { ...DEFAULTS.thresholds, ...(user.thresholds ?? {}) },
    recovery: { ...DEFAULTS.recovery, ...(user.recovery ?? {}) },
    workspaceFiles: { ...DEFAULTS.workspaceFiles, ...(user.workspaceFiles ?? {}) },
    checks: { ...DEFAULTS.checks, ...(user.checks ?? {}) },
  };

  if (!Array.isArray(settings.owners)
    || settings.owners.some((o) => typeof o !== "string" || !/^[A-Za-z0-9-]+$/.test(o))) {
    throw new Error(`${file}: "owners" must list GitHub account names`);
  }
  for (const key of ["exclude", "notificationClearAllRepos"] as const) {
    if (!isRepoList(settings[key])) throw new Error(`${file}: "${key}" must list repositories as "owner/name"`);
  }
  for (const key of ["notificationClearContributions", "notificationClearElsewhere"] as const) {
    if (typeof settings[key] !== "boolean") throw new Error(`${file}: "${key}" must be true or false`);
  }
  if (typeof settings.recovery.enabled !== "boolean" || typeof settings.recovery.allowWatchdogMerge !== "boolean") {
    throw new Error("Recovery enabled and allowWatchdogMerge must be booleans");
  }
  if (settings.recovery.enabled) {
    const r = settings.recovery;
    if (!/^[^/\s]+\/[^/\s]+$/.test(r.watchdogRepo) || !path.isAbsolute(r.watchdogCheckout)
      || !path.isAbsolute(r.workspaceRoot) || !r.codexCommand
      || !Number.isInteger(r.maxAttempts) || r.maxAttempts < 1 || r.maxAttempts > 5
      || !Number.isFinite(r.timeoutMinutes) || r.timeoutMinutes < 1 || r.timeoutMinutes > 240) {
      throw new Error("Invalid recovery settings: provide a watchdog repo, absolute checkout and workspace paths, and bounded attempts and timeout");
    }
  }
  return settings;
}

/**
 * Where a given repository keeps its release-age exclusions. Discovery reports GitHub's spelling of
 * a name, which an override written in another case must still match.
 */
export function workspaceFileFor(settings: Settings, repo: string): string {
  const otherCase = () =>
    Object.entries(settings.workspaceFiles).find(([name]) => name.toLowerCase() === repo.toLowerCase())?.[1];
  return settings.workspaceFiles[repo] ?? otherCase() ?? settings.workspaceFile;
}

/**
 * Secrets, read from a shell-style file.
 *
 * Deliberately not dotenv: a handful of keys does not justify a dependency, and a watchdog with no
 * dependencies cannot be broken by a dependency update, which would be an unusually stupid way for
 * this to fail. Environment variables win over the file, so a container can inject them instead.
 */
export function loadSecrets({ required = true } = {}): Secrets {
  const secrets: Record<string, string> = {};
  let raw = "";
  try {
    raw = readFileSync(secretsPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    secrets[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  for (const key of [
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_CHAT_ID",
    "HEALTHCHECKS_PING_URL",
  ]) {
    const fromEnv = process.env[key];
    if (fromEnv) secrets[key] = fromEnv;
  }

  if (required) {
    const unset = ["TELEGRAM_BOT_TOKEN", "HEALTHCHECKS_PING_URL"].filter(
      (k) => !secrets[k] || secrets[k] === "PLACEHOLDER",
    );
    if (unset.length) {
      throw new Error(
        `Missing or placeholder in ${secretsPath()} (or the environment): ${unset.join(", ")}. ` +
          `Refusing to run half-configured, because a watchdog that cannot reach you is worse ` +
          `than no watchdog: its silence looks like good news.`,
      );
    }
  }
  return secrets;
}

export function writeJsonAtomic(file: string, value: unknown, spaces?: number): void {
  const serialized = JSON.stringify(value, null, spaces);
  if (serialized === undefined) {
    throw new TypeError("Value is not JSON-serializable");
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, serialized, { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    // A failed write or rename must not leave its temporary behind; a full disk produced one per minute.
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Preserve the original write or rename error.
    }
    throw error;
  }
}
