import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { loadSettings, statePath } from "./config.ts";
import { defaultRunner, gh, GH_EXEC_OPTIONS, type Runner } from "./github.ts";
import { PRUNE_BRANCH_PREFIX } from "./prune.ts";

/**
 * Clears automated threads in the reader's own repositories from the GitHub notification inbox.
 *
 * Renovate opens, rebases and merges pull requests all day, and every one of those lands in the
 * inbox of everyone watching the repository, as does each release-please update, each release a
 * merge publishes, and the activity on pull requests agents open as the reader. GitHub can only
 * filter watched activity by event type, never by author, so muting it would also mute pull
 * requests from people. Marking the threads done after they arrive is the only way to keep one
 * without the other.
 */

/** Dependency bots whose pull requests, and the releases their merges publish, are cleared. */
const AUTHORS = new Set(["renovate[bot]"]);

/**
 * Reasons that keep a thread in the inbox even on a dependency pull request. A mention is a person
 * asking the reader something, which is the one thing on these threads worth seeing.
 */
const KEEP_REASONS = new Set(["mention", "team_mention"]);

/** GitHub asks for this many seconds between polls unless X-Poll-Interval says otherwise. */
const DEFAULT_POLL_SECONDS = 60;

/**
 * How often the sweep lists the whole inbox although the ETag says nothing changed. The listing is
 * ordered by when a notification was last delivered, and the reader's own actions deliver nothing,
 * so merging a pull request whose thread is not on the first page leaves that page, and its ETag,
 * as they were. Measured in December 2026.
 */
const FULL_LISTING_MS = 15 * 60_000;

/** How long a thread that carried a mention is protected after its last mention. */
const MENTION_KEEP_MS = 90 * 86_400_000;

export type Thread = {
  id: string;
  reason: string;
  updated_at: string;
  subject: { type: string; title: string; url: string | null };
  repository: { full_name: string };
};

/**
 * Where the last poll left off.
 *
 * `decided` maps a thread id to the updated_at it had when the sweep last looked it up, whether it
 * was cleared or kept. The listing has to ask for read threads too, since opening a pull request or
 * its email marks the thread read without removing it from the inbox, and GitHub's listing then
 * also returns threads already marked done. Remembering every decision is what stops each poll
 * from looking up the same threads again while they stay listed.
 *
 * `mentioned` maps a thread id to when it last carried a mention, taken from its updated_at so
 * that listing the same thread again does not renew it. A thread's reason only reflects its latest
 * event, so a Renovate rebase after a mention would otherwise make the mention look like routine
 * activity.
 *
 * `clearAllRepos` is the lowercased list of repositories cleared entirely, as of the last run. A
 * repository added to it makes the next poll start over; see forNewRepos.
 *
 * `etag` is the first page's ETag from the last poll, and `listedAt` when the sweep last listed
 * the whole inbox.
 */
export type SweepState = {
  etag?: string;
  listedAt?: number;
  nextPollAt?: number;
  decided?: Record<string, string>;
  mentioned?: Record<string, number>;
  clearAllRepos?: string[];
};

export type Response = { status: number; headers: Map<string, string>; body: string };

/** Fetches one endpoint and returns the response even for a 304. Injectable for tests. */
export type Fetch = (endpoint: string, headers: Record<string, string>) => Promise<Response>;

/** Parse `gh api -i` output: a status line, headers, a blank line, then the body. */
export function parseResponse(output: string): Response {
  const split = output.search(/\r?\n\r?\n/);
  const head = split === -1 ? output : output.slice(0, split);
  const body = split === -1 ? "" : output.slice(split).replace(/^\r?\n\r?\n/, "");
  const [statusLine = "", ...lines] = head.split(/\r?\n/);
  const status = Number(/^HTTP\/[\d.]+ (\d{3})/.exec(statusLine)?.[1]);
  if (!Number.isInteger(status)) throw new Error(`Unexpected gh output: ${statusLine.slice(0, 80)}`);
  const headers = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status, headers, body };
}

/**
 * Turn one gh run into a response. gh exits non-zero on a 304 but still prints the status line, so
 * a 304 is the only failed exit that counts as an answer. Any other error, or output that is not
 * an HTTP response, fails the run.
 */
export function interpret(endpoint: string, error: Error | null, stdout: string, stderr: string): Response {
  const failure = () => new Error(`gh api ${endpoint}: ${stderr.trim() || error?.message}`);
  let response: Response;
  try {
    response = parseResponse(stdout);
  } catch (parseError) {
    throw error ? failure() : parseError;
  }
  if (error && response.status !== 304) throw failure();
  return response;
}

const defaultFetch: Fetch = (endpoint, headers) =>
  new Promise((resolve, reject) => {
    const args = ["api", "-i", endpoint, "--cache", "0"];
    for (const [name, value] of Object.entries(headers)) args.push("-H", `${name}: ${value}`);
    execFile("gh", args, GH_EXEC_OPTIONS, (error, stdout, stderr) => {
      try {
        resolve(interpret(endpoint, error, stdout, stderr));
      } catch (failure) {
        reject(failure);
      }
    });
  });

/** gh reports HTTP failures as "(HTTP 404)". Matching that, not a bare number, keeps PR #404 out. */
const isGone = (error: unknown): boolean => /\(HTTP (404|410)\)/.test((error as Error).message);

type Pull = {
  user?: { login?: string; type?: string };
  head?: { ref?: string };
  state?: "open" | "closed";
  closed_at?: string | null;
};
/** An issue comment, review or review comment. Reviews carry submitted_at instead of created_at. */
type Comment = {
  user?: { login?: string; type?: string } | null;
  body?: string | null;
  created_at?: string;
  submitted_at?: string | null;
};

const isDependencyBot = (pr: Pull): boolean => AUTHORS.has(pr.user?.login ?? "");

/**
 * release-please opens its pull requests from branches named release-please--branches--<base>, for
 * example release-please--branches--main--components--<name>.
 */
const isReleasePleasePr = (pr: Pull): boolean =>
  pr.user?.type === "Bot" && (pr.head?.ref?.startsWith("release-please--") ?? false);

/**
 * The prune pushes with the reader's gh token, so its pull requests are the reader's own and only
 * their branch tells them apart. classify() still checks the author, so a person's branch named
 * like the prune's stays theirs.
 */
const isPrunePr = (pr: Pull): boolean => pr.head?.ref?.startsWith(PRUNE_BRANCH_PREFIX) ?? false;

/**
 * What automation a thread in one of the reader's repositories comes from:
 * - "renovate": a pull request Renovate opened.
 * - "release-pr": a release-please pull request, which picks up every merge, Renovate's included.
 * - "prune": a pull request the prune job opened as the reader, open or closed. A person's comment
 *   after the close does not keep it as it would keep "own-closed", since nobody is waiting on an
 *   answer from the reader there; a person's mention still does.
 * - "release": a release a bot published for the merge of a Renovate or release-please pull
 *   request, or of one the reader opened.
 * - "own-closed": a closed pull request the reader opened that no other person has commented on or
 *   reviewed since it closed. Agents working as the reader open most of these, and their merges and
 *   the review bots that comment afterwards fill the inbox.
 * - "clear-all": any thread, of any type and for any reason, in a repository listed to be cleared
 *   entirely. Agents act as the reader there, so even a mention or review request is theirs.
 * Other repositories are never classified, because there the same threads are someone else's work,
 * such as an upstream release that ships the reader's fix.
 */
export type Origin = "renovate" | "release-pr" | "prune" | "release" | "own-closed" | "clear-all";

/** A thread's origin, with the pull request's comments when deciding it already fetched them. */
export type Classified = { origin: Origin; comments?: Comment[] };

/**
 * Facts about the reader, looked up at most once per run and only when a thread needs them.
 * `clearsAll` only says whether a repository is listed to be cleared entirely; classify() still
 * requires it to be one of the reader's.
 */
export type Reader = {
  login: () => Promise<string>;
  owns: (repo: string) => Promise<boolean>;
  clearsAll: (repo: string) => boolean;
};

/**
 * A Reader backed by gh. The reader's repositories are those of the listed owners, or of the
 * reader's own account when none are listed. A failed lookup is forgotten, so it does not fail
 * every later thread. A repository listed in `clearAll` matches by the full name GitHub reports for
 * the thread, which after a rename is the new name.
 */
export function reader(owners: string[] = [], runner: Runner = defaultRunner, clearAll: string[] = []): Reader {
  let value: Promise<string> | undefined;
  const login = () => (value ??= gh<{ login: string }>("user", { runner }).then((u) => u.login)
    .catch((error: unknown) => { value = undefined; throw error; }));
  const listed = new Set(owners.map((owner) => owner.toLowerCase()));
  const everything = new Set(clearAll.map((repo) => repo.toLowerCase()));
  return {
    login,
    owns: async (repo) => {
      const owner = repo.split("/")[0]!.toLowerCase();
      return listed.size > 0 ? listed.has(owner) : owner === (await login()).toLowerCase();
    },
    clearsAll: (repo) => everything.has(repo.toLowerCase()),
  };
}

/**
 * Classify a thread, or null when it comes from a person, is in someone else's repository, or no
 * longer exists. See Origin. The repository is checked before anything is looked up.
 */
export async function classify(thread: Thread, me: Reader, runner: Runner = defaultRunner): Promise<Classified | null> {
  const url = thread.subject.url;
  const repo = thread.repository.full_name;
  if (me.clearsAll(repo)) return await me.owns(repo) ? { origin: "clear-all" } : null;
  if (url === null || !["PullRequest", "Release"].includes(thread.subject.type) || !await me.owns(repo)) return null;
  try {
    if (thread.subject.type === "PullRequest") {
      const pr = await gh<Pull>(url, { runner });
      if (isDependencyBot(pr)) return { origin: "renovate" };
      if (isReleasePleasePr(pr)) return { origin: "release-pr" };
      const prune = isPrunePr(pr);
      if (!prune && (pr.state !== "closed" || !pr.closed_at)) return null;
      const login = await me.login();
      if (pr.user?.login !== login) return null;
      if (prune) return { origin: "prune" };
      const comments = await pullComments(repo, url, runner);
      return answeredSince(comments, login, pr.closed_at!) ? null : { origin: "own-closed", comments };
    }
    const release = await gh<{ tag_name: string; author?: { type?: string } | null }>(url, { runner });
    if (release.author?.type !== "Bot") return null;
    const { sha } = await gh<{ sha: string }>(`repos/${repo}/commits/${encodeURIComponent(release.tag_name)}`, { runner });
    const pulls = await gh<Pull[]>(`repos/${repo}/commits/${sha}/pulls`, { runner });
    if (pulls.some((p) => isDependencyBot(p) || isReleasePleasePr(p))) return { origin: "release" };
    if (pulls.length === 0) return null;
    const login = await me.login();
    return pulls.some((p) => p.user?.login === login) ? { origin: "release" } : null;
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

/** Every issue comment, review and review comment on a pull request. */
async function pullComments(repo: string, pullUrl: string, runner: Runner): Promise<Comment[]> {
  const number = pullUrl.split("/").pop();
  const lists = await Promise.all([`repos/${repo}/issues/${number}/comments`, `${pullUrl}/reviews`, `${pullUrl}/comments`]
    .map((endpoint) => gh<Comment[]>(`${endpoint}?per_page=100`, { paginate: true, runner })));
  return lists.flat();
}

/** Agents comment as the reader, so the reader's own comments are not a person to answer. */
const isPersonOtherThan = (comment: Comment, login: string): boolean =>
  comment.user?.type !== "Bot" && comment.user?.login !== login;

/**
 * Whether another person commented or reviewed at or after a pull request closed. A comment with
 * no readable date counts, so the thread is kept rather than lost.
 */
export function answeredSince(comments: Comment[], login: string, closedAt: string): boolean {
  const closed = Date.parse(closedAt);
  return comments.some((c) => {
    if (!isPersonOtherThan(c, login)) return false;
    const at = Date.parse(c.submitted_at ?? c.created_at ?? "");
    return Number.isNaN(at) || at >= closed;
  });
}

/**
 * Whether another person, not a bot or the reader, mentions the reader or a team. Bots write the
 * reader's handle into changelogs and reviews, and GitHub gives such a thread the reason "mention"
 * too, so the reason alone cannot tell a bot's mention from a person's. A team mention is matched
 * as any @owner/name, which also matches scoped package names and so errs towards keeping.
 */
export function personMentions(comments: Comment[], login: string): boolean {
  const handle = login.replace(/[^A-Za-z0-9-]/g, "");
  // The lookarounds keep e-mail addresses, URL paths and @reader-bot from counting as @reader.
  const mention = new RegExp(`(?<![A-Za-z0-9_./-])@(${handle}(?![A-Za-z0-9-])|[A-Za-z0-9-]+/[A-Za-z0-9_.-]+)`, "i");
  return comments.some((c) => isPersonOtherThan(c, login) && mention.test(c.body ?? ""));
}

/**
 * Whether a mention in the last 90 days keeps an automated thread in the inbox. On a Renovate pull
 * request any mention does. A release cannot be commented on, so a mention there is in notes a bot
 * wrote, such as release-please crediting the reader. On a release-please pull request the
 * changelog mentions the reader, and on the reader's own pull requests, prune ones included, review
 * bots do, so there only another person's mention counts. A pull request deleted meanwhile has none.
 */
async function mentionKeeps(
  thread: Thread,
  { origin, comments }: Classified,
  mentionedAt: number | undefined,
  me: Reader,
  runner: Runner,
): Promise<boolean> {
  if (mentionedAt === undefined) return false;
  switch (origin) {
    case "renovate": return true;
    case "release":
    case "clear-all": return false;
    case "release-pr":
    case "prune":
    case "own-closed": {
      let list = comments;
      try {
        list ??= await pullComments(thread.repository.full_name, thread.subject.url as string, runner);
      } catch (error) {
        if (isGone(error)) return false;
        throw error;
      }
      return personMentions(list, await me.login());
    }
  }
}

export function notificationStatePath(): string {
  return path.join(path.dirname(statePath()), "notifications.json");
}

/**
 * Threads in a newly listed repository were decided under the old rules, so a repository added to
 * `clearAll` forgets everything but the mentions and the poll deadline, and the next poll decides
 * every thread again. Removing a repository needs nothing: what was cleared stays cleared, and new
 * threads there are decided under the shorter list.
 */
export function forNewRepos(state: SweepState, clearAll: string[]): SweepState {
  const repos = clearAll.map((repo) => repo.toLowerCase());
  const known = new Set(state.clearAllRepos ?? []);
  if (repos.every((repo) => known.has(repo))) return { ...state, clearAllRepos: repos };
  const { mentioned, nextPollAt } = state;
  return { ...(mentioned && { mentioned }), ...(nextPollAt !== undefined && { nextPollAt }), clearAllRepos: repos };
}

/** An unreadable state file costs one full listing, so it resets rather than failing. */
export function loadSweepState(file = notificationStatePath()): SweepState {
  try {
    const state = JSON.parse(readFileSync(file, "utf8")) as SweepState;
    return state && typeof state === "object" && !Array.isArray(state) ? state : {};
  } catch {
    return {};
  }
}

export function saveSweepState(state: SweepState, file = notificationStatePath()): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export type SweepReport = { polled: boolean; cleared: Thread[]; errors: string[]; state: SweepState };

/**
 * One poll of the inbox.
 *
 * The first request is conditional on the ETag of the previous one. GitHub answers a 304 when the
 * first page did not change, and a 304 does not count against the rate limit. GitHub answers
 * If-Modified-Since with a 200 even then, so it is not used. A changed first page, or the first
 * poll at least FULL_LISTING_MS after the last listing, costs a listing of every thread, one
 * request per 50, plus a few lookups for each thread in the reader's repositories not decided
 * before. Threads elsewhere cost none. A quiet inbox therefore costs one listing at the first poll
 * at least FULL_LISTING_MS after the previous one.
 *
 * The listing never uses `since`. GitHub filters it by when a notification was last delivered,
 * not by the updated_at it reports, and the reader's own actions deliver nothing. Once `since` had
 * moved past the last notification on a pull request the reader then merged, the thread never came
 * back in a listing, so its last decision, taken while it was open, stood.
 *
 * A lookup that fails is reported and the rest of the threads are still handled, so one repository
 * the token cannot read does not leave the whole inbox uncleared.
 */
export async function sweep({
  state: saved,
  now = Date.now(),
  dryRun = false,
  owners = [],
  clearAll = [],
  fetch = defaultFetch,
  runner = defaultRunner,
  log = console.log,
}: {
  state: SweepState;
  now?: number;
  dryRun?: boolean;
  owners?: string[];
  clearAll?: string[];
  fetch?: Fetch;
  runner?: Runner;
  log?: (line: string) => void;
}): Promise<SweepReport> {
  const state = forNewRepos(saved, clearAll);
  if (state.nextPollAt !== undefined && now < state.nextPollAt) {
    return { polled: false, cleared: [], errors: [], state };
  }
  const conditional: Record<string, string> = state.etag ? { "If-None-Match": state.etag } : {};
  const first = await fetch("notifications?all=true&per_page=1", conditional);
  const interval = Number(first.headers.get("x-poll-interval")) || DEFAULT_POLL_SECONDS;
  // A 200 without an ETag makes the next poll unconditional.
  const etag = first.status === 304 ? state.etag : first.headers.get("etag");
  const { etag: _previous, ...rest } = state;
  const polled: SweepState = { ...rest, ...(etag === undefined ? {} : { etag }), nextPollAt: now + interval * 1000 };
  const due = state.listedAt === undefined || now - state.listedAt >= FULL_LISTING_MS;
  if (first.status === 304 && !due) return { polled: true, cleared: [], errors: [], state: polled };
  if (first.status !== 200 && first.status !== 304) throw new Error(`GitHub answered ${first.status} for notifications`);

  const threads = await gh<Thread[]>("notifications?all=true&per_page=50", { paginate: true, runner });

  // A thread GitHub no longer lists cannot come back unchanged, so its entry goes.
  const listed = new Set(threads.map((thread) => thread.id));
  const decided = Object.fromEntries(Object.entries(state.decided ?? {}).filter(([id]) => listed.has(id)));
  const mentioned = Object.fromEntries(Object.entries(state.mentioned ?? {})
    .filter(([, at]) => now - at < MENTION_KEEP_MS));
  const done: Thread[] = [];
  const errors: string[] = [];
  const me = reader(owners, runner, clearAll);
  let undecidedListed = false;
  for (const thread of threads) {
    if (KEEP_REASONS.has(thread.reason)) mentioned[thread.id] = Math.max(mentioned[thread.id] ?? 0, Date.parse(thread.updated_at));
    if (decided[thread.id] === thread.updated_at) continue;
    let classified: Classified | null;
    let keep: boolean;
    try {
      classified = await classify(thread, me, runner);
      keep = classified !== null && await mentionKeeps(thread, classified, mentioned[thread.id], me, runner);
    } catch (error) {
      errors.push(`${thread.repository.full_name} ${thread.subject.title}: ${(error as Error).message}`);
      undecidedListed ||= me.clearsAll(thread.repository.full_name);
      continue;
    }
    decided[thread.id] = thread.updated_at;
    if (classified === null || keep) continue;
    if (!dryRun) await markDone(thread.id, runner);
    done.push(thread);
    // A CheckSuite thread has no subject URL and so no number.
    const number = thread.subject.url?.split("/").pop() ?? "-";
    log(`${dryRun ? "would clear" : "cleared"} ${thread.repository.full_name} ${thread.subject.type} ${number} (${thread.reason}) ${thread.subject.title}`);
  }
  const next: SweepState = { ...polled, listedAt: now, decided, mentioned };
  if (undecidedListed) {
    // The next poll lists again instead of waiting for the inbox to change.
    const { etag: _, ...unconditional } = next;
    return { polled: true, cleared: done, errors, state: unconditional };
  }
  return { polled: true, cleared: done, errors, state: next };
}

/** DELETE marks a thread done, which removes it from the inbox until something new happens on it. */
export async function markDone(id: string, runner: Runner = defaultRunner): Promise<void> {
  if (!/^\d+$/.test(id)) throw new Error(`Unexpected notification thread id ${id}`);
  await runner("gh", ["api", "-X", "DELETE", `notifications/threads/${id}`, "--silent"]);
}

/**
 * A dry run starts from empty state, so it lists the whole inbox instead of waiting for a change.
 * State is saved before lookup errors fail the run, so the threads that were cleared stay cleared.
 */
export async function runSweep(argv = process.argv): Promise<void> {
  const dryRun = argv.includes("--dry-run");
  const { notificationOwners: owners, notificationClearAllRepos: clearAll } = loadSettings();
  const report = await sweep({ state: dryRun ? {} : loadSweepState(), dryRun, owners, clearAll });
  if (!dryRun) saveSweepState(report.state);
  if (report.errors.length > 0) throw new Error(`${report.errors.length} lookups failed:\n${report.errors.join("\n")}`);
}
