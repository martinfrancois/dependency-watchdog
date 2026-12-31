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

/**
 * Threads looked up at the same time. The first run after a rule was added looks up every listed
 * thread, which one at a time can outlast the 15 minutes the service unit allows.
 */
const LOOKUPS_AT_ONCE = 5;

export type Thread = {
  id: string;
  reason: string;
  updated_at: string;
  subject: { type: string; title: string; url: string | null };
  repository: { full_name: string; private?: boolean };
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
 * repository added to it makes the next poll start over; see forNewRules.
 *
 * `rules` lists the optional rules that were on in the last run. Turning one on makes the
 * next poll start over too.
 *
 * `waiting` maps a thread kept because a person waits for an answer to when it was last looked up.
 * The reader's answer often leaves the thread's updated_at as it was (56 of 116 threads measured in
 * December 2026), so `decided` alone would keep an answered thread for good.
 *
 * `etag` is the first page's ETag from the last poll, and `listedAt` when the sweep last listed
 * the whole inbox.
 */
/** An optional rule: `notificationClearContributions` and `notificationClearElsewhere` in the settings. */
export type Rule = "contributions" | "elsewhere";

export type SweepState = {
  etag?: string;
  listedAt?: number;
  nextPollAt?: number;
  decided?: Record<string, string>;
  mentioned?: Record<string, number>;
  clearAllRepos?: string[];
  rules?: Rule[];
  waiting?: Record<string, number>;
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
  head?: { ref?: string; sha?: string };
  merged_at?: string | null;
  state?: "open" | "closed";
  closed_at?: string | null;
  created_at?: string;
  body?: string | null;
};
type Issue = { closed_by?: { login?: string } | null; user?: { login?: string; type?: string } | null; state?: "open" | "closed" };
/** An issue comment, review or review comment. Reviews carry submitted_at instead of created_at. */
type Comment = {
  url?: string;
  reactions?: { "+1"?: number };
  /** Reviews only: the verdict and the commit it is about. */
  state?: string;
  commit_id?: string | null;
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
 * - "contribution": with `notificationClearContributions` on, activity in a public repository that
 *   the reader's automation for contributors deals with. See classifyIssue and classifyContributorPr.
 * - "elsewhere": with `notificationClearElsewhere` on, a pull request in someone else's public
 *   repository that the reader opened. See classifyElsewhere.
 * Other threads in other repositories are never classified, because there the same threads are someone else's work,
 * such as an upstream release that ships the reader's fix.
 */
export type Origin = "renovate" | "release-pr" | "prune" | "release" | "own-closed" | "clear-all" | "contribution" | "elsewhere";

/**
 * A thread's origin, with the pull request's comments when deciding it already fetched them.
 * `waiting` keeps the thread because a person on it waits for the reader's answer.
 */
export type Classified = { origin: Origin; comments?: Comment[]; waiting?: boolean };

/**
 * Facts about the reader, looked up at most once per run and only when a thread needs them.
 * `clearsAll` only says whether a repository is listed to be cleared entirely; classify() still
 * requires it to be one of the reader's.
 */
export type Reader = {
  login: () => Promise<string>;
  owns: (repo: string) => Promise<boolean>;
  clearsAll: (repo: string) => boolean;
  follows: (rule: Rule) => boolean;
};

/**
 * A Reader backed by gh. The reader's repositories are those of the listed owners, or of the
 * reader's own account when none are listed. A failed lookup is forgotten, so it does not fail
 * every later thread. A repository listed in `clearAll` matches by the full name GitHub reports for
 * the thread, which after a rename is the new name.
 */
export function reader(
  owners: string[] = [],
  runner: Runner = defaultRunner,
  clearAll: string[] = [],
  rules: Rule[] = [],
): Reader {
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
    follows: (rule) => rules.includes(rule),
  };
}

/**
 * Classify a thread, or null when it comes from a person, is in someone else's repository, or no
 * longer exists. See Origin. The repository is checked before anything is looked up. With
 * `notificationClearElsewhere` on, pull requests in someone else's repository are looked up too.
 */
export async function classify(thread: Thread, me: Reader, runner: Runner = defaultRunner): Promise<Classified | null> {
  const url = thread.subject.url;
  const repo = thread.repository.full_name;
  if (me.clearsAll(repo)) return await me.owns(repo) ? { origin: "clear-all" } : null;
  const isPublic = thread.repository.private === false;
  if (url !== null && thread.subject.type === "PullRequest" && isPublic && me.follows("elsewhere") && !await me.owns(repo)) {
    return await classifyElsewhere(thread, url, me, runner);
  }
  const contributions = isPublic && me.follows("contributions");
  const types = contributions ? ["PullRequest", "Release", "Issue"] : ["PullRequest", "Release"];
  if (url === null || !types.includes(thread.subject.type) || !await me.owns(repo)) return null;
  try {
    if (thread.subject.type === "Issue") return await classifyIssue(url, me, runner);
    if (thread.subject.type === "PullRequest") {
      const pr = await gh<Pull>(url, { runner });
      if (isDependencyBot(pr)) return { origin: "renovate" };
      if (isReleasePleasePr(pr)) return { origin: "release-pr" };
      if (contributions && pr.user?.type !== "Bot" && pr.user?.login !== await me.login()) {
        return await classifyContributorPr(repo, url, pr, me, runner);
      }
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
    if (contributions && pulls.some((p) => p.user?.type !== "Bot")) return { origin: "release" };
    const login = await me.login();
    return pulls.some((p) => p.user?.login === login) ? { origin: "release" } : null;
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

/**
 * An issue the reader opened, or a closed one anybody opened. It is handled unless a person's
 * comment waits for an answer. An open issue somebody else reported stays.
 */
async function classifyIssue(url: string, me: Reader, runner: Runner): Promise<Classified | null> {
  const issue = await gh<Issue>(url, { runner });
  const login = await me.login();
  if (issue.user?.login !== login && issue.state !== "closed") return null;
  const comments = await gh<Comment[]>(`${url}/comments?per_page=100`, { paginate: true, runner });
  const open = unanswered(comments, login)
    .filter((c) => !claimSettled(c, comments, login, issue.state === "closed"));
  return { origin: "contribution", waiting: await anyWaiting(open, login, runner) };
}

/**
 * A pull request another person opened. While it is open the reader's automation reviews it and
 * reads its comments, so only a mention of the reader, in the description too, waits for an answer.
 * Nothing watches it once it is closed, so any comment from then on does.
 */
async function classifyContributorPr(repo: string, url: string, pr: Pull, me: Reader, runner: Runner): Promise<Classified> {
  const login = await me.login();
  const description: Comment = { user: pr.user ?? null, body: pr.body ?? "", created_at: pr.created_at ?? "" };
  const open = unanswered([description, ...await pullComments(repo, url, runner)], login)
    .filter((c) => pr.state === "closed" && pr.closed_at
      ? answeredSince([c], login, pr.closed_at)
      : personMentions([c], login, repo));
  return { origin: "contribution", waiting: await anyWaiting(open, login, runner) };
}

/** Accounts GitHub lists as people that only post reports from CI. */
const REPORTERS = new Set(["codecov-commenter", "coveralls"]);

/**
 * A pull request the reader opened in someone else's repository. It waits while a person's comment
 * or a bot's mention of the reader has no answer, and while a review of its latest commit requests
 * changes. An approval only waits if it asks something, and a merge settles what was written before
 * it. One that someone else closed without merging stays. So does every pull request another person
 * opened, because one that only names the reader may credit their work, which they want to know.
 */
async function classifyElsewhere(thread: Thread, url: string, me: Reader, runner: Runner): Promise<Classified | null> {
  const repo = thread.repository.full_name;
  try {
    const pr = await gh<Pull>(url, { runner });
    const login = await me.login();
    if (pr.user?.login !== login) return null;
    if (pr.state === "closed" && !pr.merged_at) {
      const { closed_by } = await gh<Issue>(`repos/${repo}/issues/${url.split("/").pop()}`, { runner });
      if (closed_by?.login !== login) return null;
    }
    const comments = (await pullComments(repo, url, runner)).filter((c) => !REPORTERS.has(c.user?.login ?? ""));
    if (pr.state !== "closed" && changesRequested(comments, pr.head?.sha, login)) return { origin: "elsewhere", waiting: true };
    const open = unanswered(comments, login, true).filter((c) => !(c.state === "APPROVED" && !c.body?.includes("?"))
      && !(pr.merged_at && writtenAt(c) < Date.parse(pr.merged_at))
      && (c.user?.type !== "Bot" || mentions(c, login, repo)));
    return { origin: "elsewhere", waiting: await anyWaiting(open, login, runner) };
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

/**
 * Whether somebody's latest verdict, a bot's included, requests changes to the latest commit, and
 * the reader has not commented since. After a push the reviewer has to look again first.
 */
export function changesRequested(comments: Comment[], head: string | undefined, login: string): boolean {
  const verdicts = new Map<string | undefined, Comment>();
  for (const review of comments.filter((c) => ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(c.state ?? ""))
    .sort((a, b) => writtenAt(a) - writtenAt(b))) verdicts.set(review.user?.login, review);
  return [...verdicts.values()].some((review) => review.state === "CHANGES_REQUESTED" && review.commit_id === head
    && !(writtenAt(review) < lastWritten(comments, login)));
}

/** When the reader last wrote something, or -Infinity. A bare approval is not an answer. */
const lastWritten = (comments: Comment[], login: string): number =>
  Math.max(...comments.filter((c) => c.user?.login === login && c.body?.trim()).map(writtenAt).filter((at) => !Number.isNaN(at)), -Infinity);

/** NaN when the comment has no readable date. */
const writtenAt = (comment: Comment): number => Date.parse(comment.submitted_at ?? comment.created_at ?? "");

/**
 * Other people's comments the reader has not commented after. A review without text, such as a bare
 * approval, neither asks nor answers anything: its inline comments are in the list themselves. A
 * comment without a readable date counts, and so does one written in the same second. Bots only
 * count `withBots`.
 */
export function unanswered(comments: Comment[], login: string, withBots = false): Comment[] {
  const last = lastWritten(comments, login);
  return comments.filter((c) => c.body?.trim() && !(writtenAt(c) < last)
    && (isPersonOtherThan(c, login) || (withBots && c.user?.type === "Bot")));
}

/** `/take` or `/untake` at the start of a line, as the claim workflow reads them. */
const CLAIM_COMMAND = /^[ \t]*\/[ \t\u00A0]*(?:un)?take(?![a-z0-9_/])/im;
/** A request in plain words, a little wider than the ones the claim workflow answers. */
const CLAIM_REQUEST = /\b(?:take|work on|pick up|grab|assign)\b.{0,20}\b(?:this|it|me|issue)\b/i;
/**
 * A whole sentence that asks for the issue and nothing else, such as "Can I take this?" or "Could you
 * assign it to me?". "Can you take this?" asks the reader to do the work, so it is not one.
 */
const CLAIM_QUESTION = new RegExp("^\\W*(?:(?:hi|hey|hello)\\b[^,]*,\\s*)?(?:"
  + "(?:can|could|may) i (?:please )?(?:take|work on|pick up|grab) (?:this|it)(?: one| issue)?"
  + "|(?:can|could) you (?:please )?assign (?:me(?: to)? (?:this|it)(?: one| issue)?|(?:this|it)(?: one| issue)? to me)"
  + ")(?:,? please)?\\s*\\?$", "i");

/**
 * Whether the claim workflow dealt with a comment that claims an issue or gives it up. The workflow
 * names the commenter first, and marks its answer to a request in plain words `claim-hint`. Such an
 * answer only settles the commenter's last comment before it. An answer that also names the reader
 * hands the claim to them, for example on an issue without the labels that open it for
 * contributors. A comment that asks anything besides the claim stays, since the workflow does not
 * read the rest. On a closed issue there is nothing left to claim.
 */
export function claimSettled(comment: Comment, comments: Comment[], login: string, closed: boolean): boolean {
  const body = comment.body ?? "";
  const command = CLAIM_COMMAND.test(body);
  if (!command && !CLAIM_REQUEST.test(body)) return false;
  if (body.match(/[^.?!\n]*\?/g)?.some((question) => !CLAIM_QUESTION.test(question))) return false;
  if (command && closed) return true;
  const who = comment.user?.login?.toLowerCase();
  const later = comments.filter((c) => c !== comment && writtenAt(c) >= writtenAt(comment))
    .sort((a, b) => writtenAt(a) - writtenAt(b));
  const answer = later.find((c) => c.user?.type === "Bot"
    && /^(?:<!--.*?-->\s*)?@([A-Za-z0-9-]+)/.exec(c.body ?? "")?.[1]?.toLowerCase() === who);
  if (!answer) return false;
  const text = answer.body!.replace(/https?:\/\/\S+/g, "");
  const askedLast = !later.slice(0, later.indexOf(answer)).some((c) => c.user?.login?.toLowerCase() === who);
  const namesReader = new RegExp(`(?<![A-Za-z0-9-])${login.replace(/[^A-Za-z0-9-]/g, "")}(?![A-Za-z0-9-])`, "i").test(text);
  return (command || (askedLast && text.startsWith("<!-- claim-hint:"))) && !namesReader;
}

/** Whether one of these comments lacks the reader's thumbs up, which marks one that needs no reply. */
async function anyWaiting(comments: Comment[], login: string, runner: Runner): Promise<boolean> {
  for (const { url, reactions } of comments) {
    if (!url || !reactions?.["+1"]) return true;
    const given = await gh<{ user?: { login?: string } | null }[]>(`${url}/reactions?content=%2B1&per_page=100`, { paginate: true, runner });
    if (!given.some((reaction) => reaction.user?.login === login)) return true;
  }
  return false;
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
    const at = writtenAt(c);
    return Number.isNaN(at) || at >= closed;
  });
}

/**
 * Whether another person, not a bot or the reader, mentions the reader or a team. Bots write the
 * reader's handle into changelogs and reviews, and GitHub gives such a thread the reason "mention"
 * too, so the reason alone cannot tell a bot's mention from a person's.
 */
export function personMentions(comments: Comment[], login: string, repo: string): boolean {
  return comments.some((c) => isPersonOtherThan(c, login) && mentions(c, login, repo));
}

/**
 * The lookarounds keep e-mail addresses, URL paths and @reader-bot from counting as @reader, while
 * Markdown emphasis such as _@reader_ still does. A team can only be mentioned in repositories of its
 * own organization, so any other @scope/name is a package such as @types/node.
 */
function mentions({ body }: Comment, login: string, repo: string): boolean {
  const [handle, owner] = [login, repo.split("/")[0]!].map((name) => name.replace(/[^A-Za-z0-9-]/g, ""));
  return new RegExp(`(?<![A-Za-z0-9./-]|[A-Za-z0-9]_)@(${handle}(?![A-Za-z0-9-])|${owner}/[A-Za-z0-9_.-]+)`, "i").test(body ?? "");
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
    case "clear-all":
    case "contribution":
    case "elsewhere": return false;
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
      return personMentions(list, await me.login(), thread.repository.full_name);
    }
  }
}

export function notificationStatePath(): string {
  return path.join(path.dirname(statePath()), "notifications.json");
}

/**
 * Threads already decided were decided under the old rules, so a repository added to `clearAll`, or
 * turning a rule on, forgets everything but the mentions and the poll deadline, and the
 * next poll decides every thread again. Removing a repository or turning a rule off needs nothing: what
 * was cleared stays cleared, and new threads are decided under the current settings.
 */
export function forNewRules(state: SweepState, clearAll: string[], rules: Rule[] = []): SweepState {
  const repos = clearAll.map((repo) => repo.toLowerCase());
  const known = new Set(state.clearAllRepos ?? []);
  const current = { clearAllRepos: repos, ...(rules.length > 0 && { rules }) };
  const { rules: before = [], ...rest } = state;
  if (repos.every((repo) => known.has(repo)) && rules.every((rule) => before.includes(rule))) return { ...rest, ...current };
  const { mentioned, nextPollAt } = state;
  return { ...(mentioned && { mentioned }), ...(nextPollAt !== undefined && { nextPollAt }), ...current };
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
 * before. Threads elsewhere cost none, except pull requests while `notificationClearElsewhere` is
 * on. A quiet inbox therefore costs one listing at the first poll at least FULL_LISTING_MS after
 * the previous one, plus the lookups for threads that wait for an answer.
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
  rules = [],
  fetch = defaultFetch,
  runner = defaultRunner,
  log = console.log,
}: {
  state: SweepState;
  now?: number;
  dryRun?: boolean;
  owners?: string[];
  clearAll?: string[];
  rules?: Rule[];
  fetch?: Fetch;
  runner?: Runner;
  log?: (line: string) => void;
}): Promise<SweepReport> {
  const state = forNewRules(saved, clearAll, rules);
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
  const overdue = (at: number | undefined): boolean => at !== undefined && now - at >= FULL_LISTING_MS;
  const due = state.listedAt === undefined || overdue(state.listedAt)
    || (rules.length > 0 && Object.values(state.waiting ?? {}).some(overdue));
  if (first.status === 304 && !due) return { polled: true, cleared: [], errors: [], state: polled };
  if (first.status !== 200 && first.status !== 304) throw new Error(`GitHub answered ${first.status} for notifications`);

  const pages = await gh<Thread[]>("notifications?all=true&per_page=50", { paginate: true, runner });
  // A thread that moves while the pages are read can be on two of them.
  const threads = [...new Map(pages.map((thread) => [thread.id, thread])).values()];

  // A thread GitHub no longer lists cannot come back unchanged, so its entry goes.
  const listed = new Set(threads.map((thread) => thread.id));
  const decided = Object.fromEntries(Object.entries(state.decided ?? {}).filter(([id]) => listed.has(id)));
  const mentioned = Object.fromEntries(Object.entries(state.mentioned ?? {})
    .filter(([, at]) => now - at < MENTION_KEEP_MS));
  const done: Thread[] = [];
  const errors: string[] = [];
  const waiting = Object.fromEntries(Object.entries(state.waiting ?? {}).filter(([id]) => listed.has(id)));
  const me = reader(owners, runner, clearAll, rules);
  let undecidedListed = false;
  for (const thread of pages) {
    if (KEEP_REASONS.has(thread.reason)) mentioned[thread.id] = Math.max(mentioned[thread.id] ?? 0, Date.parse(thread.updated_at));
  }
  const undecided = threads.filter(({ id, updated_at }) =>
    decided[id] !== updated_at || (rules.length > 0 && overdue(waiting[id])));
  const decide = async (thread: Thread) => {
    const classified = await classify(thread, me, runner);
    const keep = classified === null || (classified.waiting ?? false)
      || await mentionKeeps(thread, classified, mentioned[thread.id], me, runner);
    return { classified, keep };
  };
  // Each batch is cleared before the next is looked up, so a new comment rarely slips in between.
  let batch: PromiseSettledResult<Awaited<ReturnType<typeof decide>>>[] = [];
  for (const [index, thread] of undecided.entries()) {
    const position = index % LOOKUPS_AT_ONCE;
    if (position === 0) batch = await Promise.allSettled(undecided.slice(index, index + LOOKUPS_AT_ONCE).map(decide));
    const decision = batch[position]!;
    if (decision.status === "rejected") {
      errors.push(`${thread.repository.full_name} ${thread.subject.title}: ${(decision.reason as Error).message}`);
      undecidedListed ||= me.clearsAll(thread.repository.full_name);
      continue;
    }
    decided[thread.id] = thread.updated_at;
    if (decision.value.classified?.waiting) waiting[thread.id] = now;
    else delete waiting[thread.id];
    if (decision.value.keep) continue;
    if (!dryRun) await markDone(thread.id, runner);
    done.push(thread);
    // A CheckSuite thread has no subject URL and so no number.
    const number = thread.subject.url?.split("/").pop() ?? "-";
    log(`${dryRun ? "would clear" : "cleared"} ${thread.repository.full_name} ${thread.subject.type} ${number} (${thread.reason}) ${thread.subject.title}`);
  }
  const next: SweepState = { ...polled, listedAt: now, decided, mentioned, waiting };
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
  const { owners, notificationClearAllRepos: clearAll, ...settings } = loadSettings();
  const rules: Rule[] = [
    ...(settings.notificationClearContributions ? ["contributions" as const] : []),
    ...(settings.notificationClearElsewhere ? ["elsewhere" as const] : []),
  ];
  const report = await sweep({ state: dryRun ? {} : loadSweepState(), dryRun, owners, clearAll, rules });
  if (!dryRun) saveSweepState(report.state);
  if (report.errors.length > 0) throw new Error(`${report.errors.length} lookups failed:\n${report.errors.join("\n")}`);
}
