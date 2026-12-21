import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { CheckRun, PullRequest, Commit } from "./types.ts";

const execFileAsync = promisify(execFile);

/**
 * How a command is executed. Injectable so the API-shaping code above can be tested without
 * spawning gh, which would need credentials and a network.
 */
export type Runner = (cmd: string, args: string[]) => Promise<{ stdout: string }>;

/** Limits for every gh call: large paginated listings fit, and a hung call ends. */
export const GH_EXEC_OPTIONS = { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 };

export const defaultRunner: Runner = (cmd, args) => execFileAsync(cmd, args, GH_EXEC_OPTIONS);

/**
 * Attempts for a call GitHub answers with a server error. Fired in a burst, the actions job lookups
 * drew a 502 on two or three of them in every full run, while the same calls made one at a time all
 * succeeded. Every call through gh() reads, as a GET or as a GraphQL query, which gh sends as a
 * POST, so repeating one is safe.
 */
const ATTEMPTS = 3;

/**
 * Call the GitHub API through the `gh` CLI.
 *
 * gh is already authenticated on this machine and refreshes its own token, so there is no PAT to
 * store, rotate, or leak into this repository. If that auth ever lapses, every call here throws,
 * the run aborts before pinging healthchecks.io, and the dead-man's switch fires. That is the
 * intended behaviour: a blind watchdog must not look healthy.
 *
 * A server error is retried after `retryDelayMs`, then twice that. Anything else, a 4xx included,
 * throws at once, because repeating it would give the same answer.
 */
export async function gh<T = unknown>(
  endpoint: string,
  {
    paginate = false,
    fields = {},
    runner = defaultRunner,
    retryDelayMs = 1000,
  }: { paginate?: boolean; fields?: Record<string, string>; runner?: Runner; retryDelayMs?: number } = {},
): Promise<T> {
  const args = ["api", endpoint, "--cache", "0"];
  for (const [key, value] of Object.entries(fields)) args.push("-f", `${key}=${value}`);
  if (paginate) args.push("--paginate", "--slurp");
  for (let attempt = 1; ; attempt++) {
    let stdout: string;
    try {
      ({ stdout } = await runner("gh", args));
    } catch (error) {
      // REST errors read "Server Error (HTTP 502)", a GraphQL gateway timeout only "HTTP 502".
      if (attempt >= ATTEMPTS || !/\bHTTP 5\d\d\b/.test((error as Error).message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
      continue;
    }
    const parsed = JSON.parse(stdout);
    // --slurp wraps each page in an array; flatten so callers see one list.
    return (paginate && Array.isArray(parsed) ? parsed.flat() : parsed) as T;
  }
}

/**
 * Run a GraphQL query and return its pages, one unless `paginate` is set. A paginated query takes
 * `$endCursor` and selects `pageInfo { hasNextPage endCursor }`, which gh follows.
 *
 * gh already exits non-zero when a reply carries errors, partial data included. The check here
 * keeps a reply with errors from ever reading as an answer.
 */
export async function graphql<T>(
  query: string,
  variables: Record<string, string> = {},
  { paginate = false, runner = defaultRunner }: { paginate?: boolean; runner?: Runner } = {},
): Promise<{ data: T }[]> {
  type Reply = { data?: T; errors?: { message: string }[] };
  const reply = await gh<Reply | Reply[]>("graphql", { paginate, fields: { ...variables, query }, runner });
  const pages = Array.isArray(reply) ? reply : [reply];
  for (const page of pages) {
    if (page.errors?.length || !page.data) {
      throw new Error(`GraphQL: ${page.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
    }
  }
  return pages as { data: T }[];
}

/** Fetch a file's decoded contents, or null when it does not exist on that ref. */
export async function fileContents(
  repo: string,
  filePath: string,
  ref = "HEAD",
  runner: Runner = defaultRunner,
): Promise<string | null> {
  try {
    const res = await gh<{ content: string }>(
      `repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(ref)}`,
      { runner },
    );
    return Buffer.from(res.content, "base64").toString("utf8");
  } catch (error) {
    if (/\b404\b/.test((error as Error).message)) return null;
    throw error;
  }
}

export async function openPullRequests(
  repo: string,
  runner: Runner = defaultRunner,
): Promise<PullRequest[]> {
  return gh<PullRequest[]>(`repos/${repo}/pulls?state=open&per_page=100`, {
    paginate: true,
    runner,
  });
}

/** Combined status for a ref: the rollup GitHub shows on the PR. */
type RawCheck = { name: string; conclusion: string | null; started_at?: string; completed_at?: string; steps?: unknown[]; html_url?: string };
type RawStatus = { context: string; state: string; target_url?: string };

export async function checkStatus(
  repo: string,
  sha: string,
  runner: Runner = defaultRunner,
): Promise<CheckRun[]> {
  const [checks, status] = await Promise.all([
    gh<{ check_runs: RawCheck[] }[]>(
      `repos/${repo}/commits/${sha}/check-runs?per_page=100&filter=latest`,
      { runner, paginate: true },
    ),
    gh<{ statuses: RawStatus[] }[]>(`repos/${repo}/commits/${sha}/status?per_page=100`, {
      runner, paginate: true,
    }),
  ]);
  const pages = <T>(value: T | T[]): T[] => Array.isArray(value) ? value : [value];
  const runs = toCheckRuns(
    pages(checks).flatMap((page) => page.check_runs),
    pages(status).flatMap((page) => page.statuses),
  );
  // GitHub can count time in the queue before it reports a budget block.
  for (const run of runs) {
    if (run.conclusion !== "failure" || run.steps !== undefined) continue;
    const job = run.url?.match(/\/actions\/runs\/\d+\/job\/(\d+)$/);
    if (!job) continue;
    const detail = await gh<{ steps?: unknown[]; check_run_url?: string }>(
      `repos/${repo}/actions/jobs/${job[1]}`, { runner },
    );
    if (!Array.isArray(detail.steps)) continue;
    run.steps = detail.steps.length;
    if (run.steps !== 0 || isBillingBlocked(run) || !detail.check_run_url) continue;

    const annotations = await gh<{ message: string }[]>(
      `${detail.check_run_url}/annotations`, { runner, paginate: true },
    );
    if (annotations.some((a) =>
      a.message === "The job was not started because an Actions budget is preventing further use."
    )) run.actionsBudgetBlocked = true;
  }
  return runs;
}

/**
 * Normalise the two shapes GitHub reports check results in.
 *
 * Split out from the network call because this mapping is where `steps` comes from, and `steps`
 * is what tells a real failure apart from a job that never started.
 */
export function toCheckRuns(
  checkRuns: RawCheck[],
  statuses: RawStatus[],
): CheckRun[] {
  // GitHub returns check runs newest first. The `latest` API filter still returns one run from
  // every check suite, so scheduled workflows can produce hundreds of runs with the same name.
  const latestChecks = new Map<string, RawCheck>();
  for (const run of checkRuns || []) {
    if (!latestChecks.has(run.name)) latestChecks.set(run.name, run);
  }
  const runs: CheckRun[] = [...latestChecks.values()].map((r) => ({
    name: r.name,
    conclusion: r.conclusion,
    ...(r.started_at === undefined ? {} : { started: r.started_at }),
    ...(r.completed_at === undefined ? {} : { completed: r.completed_at }),
    ...(r.steps === undefined ? {} : { steps: r.steps.length }),
    ...(r.html_url === undefined ? {} : { url: r.html_url }),
  }));
  const latest = new Map<string, RawStatus>();
  for (const status of statuses) {
    if (!latest.has(status.context)) latest.set(status.context, status);
  }
  const legacy: CheckRun[] = [...latest.values()].map((s) => ({
    name: s.context,
    conclusion: s.state === "error" ? "failure" : s.state,
    ...(s.target_url === undefined ? {} : { url: s.target_url }),
  }));
  return [...runs, ...legacy];
}

/** A longer wait needs GitHub's explicit budget annotation as well as zero steps. */
export function isBillingBlocked(run: CheckRun): boolean {
  if (run.conclusion !== "failure" || run.steps !== 0) return false;
  if (run.actionsBudgetBlocked) return true;
  if (!run.started || !run.completed) return false;
  const seconds = (Date.parse(run.completed) - Date.parse(run.started)) / 1000;
  return seconds >= 0 && seconds < 30;
}

/**
 * Recent commits on a branch, newest first.
 *
 * The author login is what matters here: a Renovate commit that reached the default branch is
 * identified by who wrote it, not by parsing its message.
 */
export async function recentCommits(
  repo: string,
  branch: string,
  limit = 20,
  runner: Runner = defaultRunner,
): Promise<Commit[]> {
  type Raw = {
    sha: string;
    html_url: string;
    commit: { message: string; committer?: { date?: string } };
    author?: { login?: string } | null;
  };
  const raw = await gh<Raw[]>(
    `repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=${limit}`,
    { runner },
  );
  return (raw || []).map((c) => ({
    sha: c.sha,
    message: c.commit.message.split("\n")[0] ?? "",
    author: c.author?.login ?? null,
    date: c.commit.committer?.date ?? "",
    url: c.html_url,
  }));
}

/**
 * Whether the platform itself requires a branch to be up to date before merging.
 *
 * Where it does, the base that was checked is always the base that lands, so a dependency update
 * cannot break the default branch by merging green against a stale base. Repositories that turn
 * this off trade that guarantee for not spending a CI run on every rebase, and it is exactly those
 * that need watching instead.
 *
 * Errors resolve to false, which means "watch it". Failing towards checking is the safe direction:
 * the cost is one extra API call, where the cost of wrongly skipping is a broken branch nobody
 * hears about.
 */
export async function strictChecksRequired(
  repo: string,
  runner: Runner = defaultRunner,
): Promise<boolean> {
  type Ruleset = { id: number };
  type Full = {
    rules?: {
      type: string;
      parameters?: { strict_required_status_checks_policy?: boolean };
    }[];
  };
  try {
    const list = await gh<Ruleset[]>(`repos/${repo}/rulesets`, { runner });
    for (const { id } of list || []) {
      const full = await gh<Full>(`repos/${repo}/rulesets/${id}`, { runner });
      for (const rule of full.rules || []) {
        if (rule.type !== "required_status_checks") continue;
        if (rule.parameters?.strict_required_status_checks_policy === true) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Whether the repository commits a lockfile at all, anywhere in the tree.
 *
 * A repository with no lockfile has nothing for lockFileMaintenance to refresh, so the absence of
 * refresh commits is correct rather than a fault. Asking GitHub is better than a per-repository
 * setting: a repository that gains or loses a lockfile changes the answer without anyone
 * remembering to update a config file.
 *
 * An API error or truncated tree fails the check so missing coverage is visible.
 */
export async function hasLockfile(repo: string, runner: Runner = defaultRunner): Promise<boolean> {
  const LOCKFILES =
    /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|Cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|gradle\.lockfile)$/;
  const tree = await gh<{ tree: { path: string }[]; truncated?: boolean }>(
    `repos/${repo}/git/trees/HEAD?recursive=1`, { runner },
  );
  if (tree.truncated) throw new Error(`Incomplete repository tree for ${repo}`);
  return tree.tree.some((e) => LOCKFILES.test(e.path));
}
