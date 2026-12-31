import { readFileSync, readdirSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { automergePrsFailing, defaultBranchBroken, refreshMissing, securityPrsStuck, staleExclusions, defaultDeps, type Deps, type Reported } from "./checks.ts";
import type { Discovery } from "./discovery.ts";
import type { Checks, CheckRun, Finding, Settings, State } from "./types.ts";

type Evidence = { source: string; args: unknown[]; value: unknown };
type CheckRecord = {
  repo: string; check: keyof Checks; status: "completed" | "disabled" | "error";
  durationMs: number; findingIds: string[]; evidence: Evidence[]; error?: string; assessment?: string;
};
export type Report = {
  schemaVersion: 1; sourceDigest: string; runId: string; startedAt: string; finishedAt: string;
  complete: boolean; settings: Settings; discovery: Discovery; checks: CheckRecord[]; findings: Finding[];
  decisions: { id: string; reason: "confirming" | "initial" | "reminder" | "cooldown" | "undecided" | "awaiting-prune"; nextEligibleAt?: string }[];
  notifications: Finding[]; resolved: string[]; nextState: State;
  delivery: Record<string, "sent" | "failed">;
};

/** Keep credentials in URLs and terminal control bytes out of saved diagnostics. */
export function safeError(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
    .replace(/https?:\/\/[^\s]+/g, "<redacted-url>")
    .replace(/[\u0000-\u001f\u007f]/g, "");
}

async function inspectRepo(repo: string, settings: Settings, deps: Deps, cache: Map<string, Promise<unknown>>, reported: Reported) {
  const findings: Finding[] = [];
  const checks: CheckRecord[] = [];
  let evidence: Evidence[] = [];
  const observed = Object.fromEntries(Object.entries(deps).map(([source, fn]) => [source,
    async (...args: unknown[]) => {
      const key = JSON.stringify([source, args]);
      if (!cache.has(key)) cache.set(key, Promise.resolve().then(() => (fn as (...a: unknown[]) => unknown)(...args)));
      const value = await cache.get(key);
      const summary = source === "fileContents" ? { present: value !== null }
        : source === "openPullRequests" ? (value as { number: number; title: string; head: unknown; created_at: string }[]).map(({ number, title, head, created_at }) => ({ number, title, head, created_at }))
        : value;
      evidence.push({ source, args, value: summary });
      return value;
    },
  ])) as Deps;
  const implementations: Record<keyof Checks, () => Promise<Finding[]>> = {
    securityPrs: () => securityPrsStuck(repo, settings, observed),
    failingPrs: () => automergePrsFailing(repo, settings, observed, reported),
    lockfileRefresh: () => refreshMissing(repo, settings, observed, reported),
    staleExclusions: () => staleExclusions(repo, settings, observed),
    defaultBranchBroken: async () => {
      const metadata = await observed.gh<{ default_branch: string }>(`repos/${repo}`);
      return defaultBranchBroken(repo, { ...settings, defaultBranch: metadata.default_branch }, observed, reported);
    },
  };
  for (const check of Object.keys(implementations) as (keyof Checks)[]) {
    evidence = [];
    const start = Date.now();
    const record: CheckRecord = { repo, check, status: "disabled", durationMs: 0, findingIds: [], evidence };
    if (settings.checks[check]) {
      try {
        const found = await implementations[check]();
        findings.push(...found);
        record.findingIds = found.map((f) => f.id);
        record.status = "completed";
        if (check === "lockfileRefresh") record.assessment = found.length
          ? "overdue maintenance PR" : "no separate maintenance alert; absence of a PR does not establish scheduler health";
        if (check === "defaultBranchBroken") {
          const headChecks = evidence.find((e) => e.source === "checkStatus")?.value as CheckRun[] | undefined;
          record.assessment = found.some((f) => f.undecided) ? "reported failure not cleared; checks since then are undecided"
            : found.length ? "failing head with dependency changes in observed history"
            : !headChecks?.length ? "no checks observed on current head; branch health unknown"
              : "no dependency-related branch finding; inspect check evidence for pending or skipped CI";
        }
      } catch (error) {
        record.status = "error";
        record.error = safeError(error);
      }
    }
    record.durationMs = Date.now() - start;
    checks.push(record);
  }
  return { checks, findings };
}

/** Whether a finding ID belongs to a repository, matching on the colon before its name. */
function findingBelongsToRepo(id: string, repo: string): boolean {
  return id.includes(`:${repo}#`) || id.endsWith(`:${repo}`) || id.includes(`:${repo}:`);
}

/** Inspect every discovered repository. A failed observation is never a resolution. */
export async function inspect(settings: Settings, discovery: Discovery, original: State, deps: Deps = defaultDeps): Promise<Report> {
  const now = Date.now();
  const state = structuredClone(original);
  const cache = new Map<string, Promise<unknown>>();
  const results: { checks: CheckRecord[]; findings: Finding[] }[] = [];
  const reported: Reported = (id) => Boolean(original.seen[id]?.notified);
  const pending = discovery.repos.entries();
  async function worker() {
    for (const [index, repo] of pending) {
      results[index] = await inspectRepo(repo, settings, deps, cache, reported);
    }
  }
  // Overlap network waits without starting a burst of requests for every repository.
  await Promise.all([worker(), worker()]);
  const checks = results.flatMap((r) => r.checks);
  const findings = results.flatMap((r) => r.findings);
  const failedRepos = new Set(checks.filter((c) => c.status === "error").map((c) => c.repo));
  const before = structuredClone(state);
  const notifications = decideNotifications(findings, state, now, settings.thresholds.escalateAfterDays, settings.thresholds.exclusionGraceDays);
  for (const [id, prior] of Object.entries(before.seen)) {
    if (!findings.some((f) => f.id === id) && [...failedRepos].some((repo) => findingBelongsToRepo(id, repo))) {
      // A confirmed incident survives an outage. An unconfirmed sighting needs two fresh runs.
      if (prior.notified !== null) state.seen[id] = prior;
    }
  }
  const due = new Set(notifications.map((f) => f.id));
  const decisions: Report["decisions"] = findings.map((f) => {
    const prev = before.seen[f.id];
    const awaitingPrune = f.id.startsWith("stale-exclusions:") && now - (prev?.first ?? now) < settings.thresholds.exclusionGraceDays * 86400_000;
    const reason = awaitingPrune ? "awaiting-prune" : f.undecided ? "undecided" : due.has(f.id) ? (prev?.notified ? "reminder" : "initial") : prev?.notified ? "cooldown" : "confirming";
    return { id: f.id, reason, ...(prev?.notified ? { nextEligibleAt: new Date(prev.notified + settings.thresholds.escalateAfterDays * 86400_000).toISOString() } : {}) };
  });
  // A decision to send is not a delivery acknowledgement.
  for (const f of notifications) state.seen[f.id]!.notified = before.seen[f.id]?.notified ?? null;
  return {
    schemaVersion: 1, sourceDigest: sourceDigest(), runId: randomUUID(), startedAt: new Date(now).toISOString(), finishedAt: new Date().toISOString(),
    complete: failedRepos.size === 0, settings, discovery, checks, findings, decisions, notifications,
    resolved: Object.keys(before.seen).filter((id) => !state.seen[id] && ![...failedRepos].some((repo) => findingBelongsToRepo(id, repo))), nextState: state, delivery: {},
  };
}

/**
 * The state after a run that observed nothing, such as one whose discovery failed: confirmed
 * incidents stay, and an unconfirmed sighting has to be seen in two fresh runs again.
 */
export function forgetUnconfirmed(state: State): State {
  return { ...state, seen: Object.fromEntries(Object.entries(state.seen).filter(([, seen]) => seen.notified !== null)) };
}

/** Checkpoint each delivered message so a later send failure does not repeat earlier messages. */
export async function deliver(report: Report, send: (finding: Finding) => Promise<void>, save: (state: State) => void): Promise<void> {
  save(report.nextState);
  for (const finding of report.notifications) {
    try {
      await send(finding);
      report.nextState.seen[finding.id]!.notified = Date.now();
      save(report.nextState);
      report.delivery[finding.id] = "sent";
    } catch (error) {
      report.delivery[finding.id] = "failed";
      throw error;
    }
  }
}

export function decideNotifications(
  findings: Finding[],
  state: State,
  now: number,
  escalateAfterDays: number,
  exclusionGraceDays = 7,
): Finding[] {
  const current = new Set(findings.map((f) => f.id));
  const toSend: Finding[] = [];

  for (const finding of findings) {
    const prev = state.seen[finding.id];
    if (!prev) {
      state.seen[finding.id] = { first: now, notified: null };
      continue;
    }
    if (finding.id.startsWith("stale-exclusions:") && now - prev.first < exclusionGraceDays * 86400_000) continue;
    if (!prev.notified) {
      toSend.push(finding);
      prev.notified = now;
      continue;
    }
    // Keep the time of the last message, so a definite failure is reminded about at the usual interval.
    if (finding.undecided) continue;
    if (now - prev.notified >= escalateAfterDays * 86400_000) {
      toSend.push({ ...finding, kind: `${finding.kind} (still open)` });
      prev.notified = now;
    }
  }

  for (const id of Object.keys(state.seen)) {
    if (!current.has(id)) delete state.seen[id];
  }
  return toSend;
}


/** Identify checked-in runtime sources, including local changes before a commit. */
export function sourceDigest(): string {
  const hash = createHash("sha256");
  for (const file of readdirSync(new URL(".", import.meta.url)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort()) {
    hash.update(file).update("\0").update(readFileSync(new URL(file, import.meta.url))).update("\0");
  }
  return hash.digest("hex");
}
