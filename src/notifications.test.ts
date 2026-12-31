import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Runner } from "./github.ts";
import {
  answeredSince,
  classify,
  interpret,
  loadSweepState,
  markDone,
  parseResponse,
  personMentions,
  reader,
  saveSweepState,
  sweep,
  type Fetch,
  type Reader,
  type Response,
  type Rule,
  type SweepState,
  type Thread,
} from "./notifications.ts";
import { PRUNE_BRANCH_PREFIX } from "./prune.ts";

const UPDATED = "2026-10-19T13:00:00Z";
const API = "https://api.github.com/";

const thread = (id: string, over: Partial<Thread> = {}): Thread => ({
  id,
  reason: "subscribed",
  updated_at: UPDATED,
  subject: { type: "PullRequest", title: `PR ${id}`, url: `${API}repos/o/r/pulls/${id}` },
  repository: { full_name: "o/r" },
  ...over,
});

const release = (id: string): Thread => thread(id, {
  subject: { type: "Release", title: `Release ${id}`, url: `${API}repos/o/r/releases/${id}` },
});

const pr = (login: string, type = login.endsWith("[bot]") ? "Bot" : "User", ref = "feature") =>
  ({ user: { login, type }, head: { ref } });
const releasePleasePr = pr("github-actions[bot]", "Bot", "release-please--branches--main");
const prunePr = { ...pr("me", "User", `${PRUNE_BRANCH_PREFIX}0123456789ab`), state: "open", closed_at: null };
const CLOSED = "2026-10-19T12:00:00Z";
const ownClosed = { ...pr("me"), state: "closed", closed_at: CLOSED };
/** The comment, review and review comment lists of pull request 5. */
const commentRoutes = (issue: unknown[], reviews: unknown[] = [], review: unknown[] = []) => ({
  "repos/o/r/issues/5/comments": issue, "repos/o/r/pulls/5/reviews": reviews, "repos/o/r/pulls/5/comments": review,
});
const comment = (login: string, at: string, body = "", type = login.endsWith("[bot]") ? "Bot" : "User") =>
  ({ user: { login, type }, created_at: at, body });

/**
 * The GitHub objects a release thread resolves through: the release, its tag's commit, and the pull
 * requests that merged that commit.
 */
const releaseRoutes = (id: string, author: { login: string; type: string } | null, pulls: unknown[]) => ({
  [`repos/o/r/releases/${id}`]: { tag_name: `v${id}`, author },
  [`repos/o/r/commits/v${id}`]: { sha: `sha${id}` },
  [`repos/o/r/commits/sha${id}/pulls`]: pulls,
});
const actions = { login: "github-actions[bot]", type: "Bot" };

const response = (status: number, headers: Record<string, string> = {}): Response => ({
  status,
  headers: new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
  body: "",
});

/**
 * A fake gh. `routes` maps an endpoint, without the API host or query, to the JSON it returns or
 * the error it throws. The inbox listing returns `threads`, and the authenticated user is "me".
 * Every call is recorded, so tests can assert what was and was not looked up.
 *
 * Like GitHub, a listing with `since` filters on when a notification was last delivered, which
 * `delivered` sets per thread id and defaults to updated_at. The reader's own actions, such as
 * merging their pull request, move updated_at but deliver nothing.
 */
function fakeGitHub(threads: Thread[], routes: Record<string, unknown> = {}, delivered: Record<string, string> = {}) {
  const deleted: string[] = [];
  const calls: string[] = [];
  const runner: Runner = async (_cmd, args) => {
    if (args.includes("DELETE")) {
      calls.push(`DELETE ${args[3]}`);
      deleted.push(args[3]!.split("/").pop()!);
      return { stdout: "" };
    }
    const endpoint = args[1]!;
    calls.push(endpoint);
    if (endpoint.startsWith("notifications")) {
      const since = /[?&]since=([^&]+)/.exec(endpoint)?.[1];
      const listed = since === undefined ? threads : threads.filter((t) => (delivered[t.id] ?? t.updated_at) >= since);
      return { stdout: JSON.stringify([listed]) };
    }
    const key = endpoint.replace(API, "").replace(/\?.*$/, "");
    if (key === "user" && !("user" in routes)) return { stdout: JSON.stringify({ login: "me" }) };
    if (!(key in routes)) throw new Error(`gh: Not Found (HTTP 404) for ${key}`);
    const value = routes[key];
    if (value instanceof Error) throw value;
    return { stdout: JSON.stringify(value) };
  };
  const lookups = () => calls.filter((c) => !c.startsWith("notifications") && !c.startsWith("DELETE"));
  return { runner, deleted, calls, lookups };
}

const lastModified = "Mon, 19 Oct 2026 13:28:39 GMT";
const etag = 'W/"changed"';
const changed: Fetch = async () => response(200, { ETag: etag, "X-Poll-Interval": "60" });
const quiet = () => {};

/**
 * An inbox whose first page does not change, as GitHub answered for it in December 2026: a 304
 * only to If-None-Match with its ETag, and a 200 to If-Modified-Since.
 */
const stableInbox: Fetch = async (_e, headers) =>
  headers["If-None-Match"] === etag
    ? response(304, { ETag: etag, "X-Poll-Interval": "60" })
    : response(200, { ETag: etag, "Last-Modified": lastModified, "X-Poll-Interval": "60" });
const me = (owns = true, clearsAll = false, rules: Rule[] = []): Reader => ({ login: async () => "me", owns: async () => owns, clearsAll: () => clearsAll, follows: (rule) => rules.includes(rule) });
const originOf = async (t: Thread, r: Reader, runner: Runner) => (await classify(t, r, runner))?.origin ?? null;

describe("parseResponse", () => {
  test("reads the status, headers and body of a 200", () => {
    const r = parseResponse("HTTP/2.0 200 OK\r\nLast-Modified: Mon, 19 Oct 2026 13:28:39 GMT\r\nX-Poll-Interval: 60\r\n\r\n[]");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("last-modified"), lastModified);
    assert.equal(r.headers.get("x-poll-interval"), "60");
    assert.equal(r.body, "[]");
  });

  test("reads a 304, which gh reports with a non-zero exit and no body", () => {
    const r = parseResponse("HTTP/2.0 304 Not Modified\nCache-Control: private\n");
    assert.equal(r.status, 304);
    assert.equal(r.body, "");
  });

  test("rejects output that is not an HTTP response", () => {
    assert.throws(() => parseResponse("gh: not logged in"), /Unexpected gh output/);
  });
});

describe("interpret", () => {
  const exit1 = new Error("Command failed: gh api");

  test("a 304 with a failed exit is an answer, not an error", () => {
    assert.equal(interpret("n", exit1, "HTTP/2.0 304 Not Modified\n\n", "gh: HTTP 304").status, 304);
  });

  test("any other failed exit is an error, even with a parseable status", () => {
    assert.throws(() => interpret("n", exit1, "HTTP/2.0 401 Unauthorized\n\n{}", "gh: Bad credentials (HTTP 401)"), /gh api n: gh: Bad credentials/);
  });

  test("a failed exit with no HTTP output reports gh's message", () => {
    assert.throws(() => interpret("n", exit1, "", "gh: not logged in"), /gh api n: gh: not logged in/);
  });

  test("a successful exit with unparseable output is still an error", () => {
    assert.throws(() => interpret("n", null, "garbage", ""), /Unexpected gh output/);
  });

  test("a 200 passes through", () => {
    assert.equal(interpret("n", null, "HTTP/2.0 200 OK\n\n[]", "").body, "[]");
  });
});

describe("originOf", () => {
  test("a Renovate pull request", async () => {
    const gh = fakeGitHub([], { "repos/o/r/pulls/7": pr("renovate[bot]") });
    assert.equal(await originOf(thread("7"), me(), gh.runner), "renovate");
  });

  test("a release-please pull request", async () => {
    const gh = fakeGitHub([], { "repos/o/r/pulls/7": releasePleasePr });
    assert.equal(await originOf(thread("7"), me(), gh.runner), "release-pr");
  });

  test("a pull request from a person, or from another bot, comes from nobody it clears", async () => {
    const gh = fakeGitHub([], {
      "repos/o/r/pulls/7": pr("someone"),
      "repos/o/r/pulls/8": pr("dependabot[bot]"),
      // A person's branch named like release-please's is still a person's pull request.
      "repos/o/r/pulls/9": pr("someone", "User", "release-please--branches--main"),
    });
    for (const id of ["7", "8", "9"]) assert.equal(await originOf(thread(id), me(), gh.runner), null);
  });

  test("a prune pull request the reader opened, open or closed", async () => {
    const gh = fakeGitHub([], {
      "repos/o/r/pulls/5": prunePr,
      "repos/o/r/pulls/6": { ...prunePr, state: "closed", closed_at: CLOSED },
      // Someone else's branch named like the prune's is still their pull request.
      "repos/o/r/pulls/7": { ...prunePr, user: { login: "someone", type: "User" } },
    });
    assert.equal(await originOf(thread("5"), me(), gh.runner), "prune");
    assert.equal(await originOf(thread("6"), me(), gh.runner), "prune");
    assert.equal(await originOf(thread("7"), me(), gh.runner), null);
    assert.ok(gh.lookups().every((c) => !c.includes("/comments") && !c.includes("/reviews")), "no comments read without a mention");
  });

  test("a bot's release of a Renovate, release-please or own merge is automated", async () => {
    const gh = fakeGitHub([], {
      ...releaseRoutes("1", actions, [pr("renovate[bot]")]),
      ...releaseRoutes("2", actions, [releasePleasePr]),
      ...releaseRoutes("3", actions, [pr("me")]),
    });
    for (const id of ["1", "2", "3"]) assert.equal(await originOf(release(id), me(), gh.runner), "release", id);
  });

  test("the reader's login is only looked up when no bot's pull request decides it", async () => {
    const gh = fakeGitHub([], releaseRoutes("1", actions, [pr("renovate[bot]")]));
    const noLogin: Reader = { login: async () => assert.fail("login looked up"), owns: async () => true, clearsAll: () => false, follows: () => false };
    await originOf(release("1"), noLogin, gh.runner);
  });

  test("a release a person published, or one for someone else's merge, stays", async () => {
    const gh = fakeGitHub([], {
      ...releaseRoutes("1", { login: "me", type: "User" }, [pr("renovate[bot]")]),
      ...releaseRoutes("2", actions, [pr("someone")]),
      ...releaseRoutes("3", actions, []),
      ...releaseRoutes("4", null, [pr("renovate[bot]")]),
    });
    for (const id of ["1", "2", "3", "4"]) assert.equal(await originOf(release(id), me(), gh.runner), null, id);
  });

  test("outside the reader's repositories nothing counts, and nothing is looked up", async () => {
    const gh = fakeGitHub([], {
      "repos/o/r/pulls/5": ownClosed, "repos/o/r/pulls/6": pr("renovate[bot]"), "repos/o/r/pulls/7": releasePleasePr,
      ...releaseRoutes("1", actions, [pr("renovate[bot]")]),
      ...commentRoutes([]),
    });
    for (const t of [thread("5"), thread("6"), thread("7"), release("1")]) assert.equal(await originOf(t, me(false), gh.runner), null);
    assert.deepEqual(gh.calls, []);
  });

  test("a closed pull request the reader opened, that nobody answered since, is the reader's own", async () => {
    const gh = fakeGitHub([], { "repos/o/r/pulls/5": ownClosed, ...commentRoutes([]) });
    assert.equal(await originOf(thread("5"), me(), gh.runner), "own-closed");
  });

  test("bots, the reader and people before the close do not keep the reader's closed pull request", async () => {
    const gh = fakeGitHub([], {
      "repos/o/r/pulls/5": ownClosed,
      ...commentRoutes(
        [comment("someone", "2026-10-19T11:00:00Z"), comment("chatgpt-codex-connector[bot]", "2026-10-19T12:05:00Z")],
        [{ ...comment("me", ""), submitted_at: "2026-10-19T12:10:00Z" }],
      ),
    });
    assert.equal(await originOf(thread("5"), me(), gh.runner), "own-closed");
  });

  test("a person who comments or reviews after the close keeps it", async () => {
    for (const routes of [
      commentRoutes([comment("someone", "2026-10-19T12:01:00Z")]),
      commentRoutes([], [{ ...comment("someone", ""), submitted_at: "2026-10-19T12:01:00Z" }]),
      commentRoutes([], [], [comment("someone", CLOSED)]),
    ]) {
      const gh = fakeGitHub([], { "repos/o/r/pulls/5": ownClosed, ...routes });
      assert.equal(await originOf(thread("5"), me(), gh.runner), null);
    }
  });

  test("an open pull request, someone else's, or one outside the reader's repositories stays", async () => {
    const open = fakeGitHub([], { "repos/o/r/pulls/5": { ...pr("me"), state: "open", closed_at: null } });
    assert.equal(await originOf(thread("5"), me(), open.runner), null);
    assert.deepEqual(open.lookups(), [`${API}repos/o/r/pulls/5`], "an open pull request costs one lookup");
    const reopened = fakeGitHub([], { "repos/o/r/pulls/5": { ...ownClosed, state: "open" }, ...commentRoutes([]) });
    assert.equal(await originOf(thread("5"), me(), reopened.runner), null, "only the state says a pull request is closed");
    const theirs = fakeGitHub([], { "repos/o/r/pulls/5": { ...ownClosed, user: { login: "someone", type: "User" } }, ...commentRoutes([]) });
    assert.equal(await originOf(thread("5"), me(), theirs.runner), null);
    const upstream = fakeGitHub([], { "repos/o/r/pulls/5": ownClosed, ...commentRoutes([]) });
    assert.equal(await originOf(thread("5"), me(false), upstream.runner), null);
  });

  test("issues and threads without a subject are never looked up", async () => {
    const gh = fakeGitHub([]);
    assert.equal(await originOf(thread("1", { subject: { type: "Issue", title: "t", url: "u" } }), me(), gh.runner), null);
    assert.equal(await originOf(thread("1", { subject: { type: "PullRequest", title: "t", url: null } }), me(), gh.runner), null);
    assert.deepEqual(gh.calls, []);
  });

  test("in a repository listed to clear everything, every thread counts and nothing is looked up", async () => {
    const gh = fakeGitHub([]);
    for (const t of [
      thread("1"),
      thread("2", { subject: { type: "Issue", title: "t", url: `${API}repos/o/r/issues/2` } }),
      thread("3", { subject: { type: "CheckSuite", title: "CI failed", url: null } }),
      thread("4", { subject: { type: "Discussion", title: "t", url: `${API}repos/o/r/discussions/4` } }),
    ]) assert.equal(await originOf(t, me(true, true), gh.runner), "clear-all", t.id);
    assert.deepEqual(gh.calls, []);
  });

  test("a repository listed to clear everything but outside the reader's repositories stays", async () => {
    const gh = fakeGitHub([], { "repos/o/r/pulls/1": pr("renovate[bot]") });
    assert.equal(await originOf(thread("1"), me(false, true), gh.runner), null);
    assert.deepEqual(gh.calls, []);
  });

  test("a pull request that no longer exists comes from nobody", async () => {
    const gh = fakeGitHub([], { "repos/o/r/pulls/9": new Error("gh: Not Found (HTTP 404)") });
    assert.equal(await originOf(thread("9"), me(), gh.runner), null);
  });

  test("pull request 404 failing for another reason is still an error", async () => {
    // execFile puts the command line, and so the URL ending in /pulls/404, into the message.
    const gh = fakeGitHub([], { "repos/o/r/pulls/404": new Error(`Command failed: gh api ${API}repos/o/r/pulls/404\ngh: Bad credentials (HTTP 401)`) });
    await assert.rejects(originOf(thread("404"), me(), gh.runner), /HTTP 401/);
  });
});

describe("reader", () => {
  test("without listed owners, the reader's repositories are those of the reader's account", async () => {
    const gh = fakeGitHub([]);
    const r = reader([], gh.runner);
    assert.equal(await r.owns("me/x"), true);
    assert.equal(await r.owns("ME/y"), true);
    assert.equal(await r.owns("someone/x"), false);
    assert.deepEqual(gh.lookups(), ["user"], "the login is looked up once");
  });

  test("listed owners replace the reader's account and need no lookup", async () => {
    const gh = fakeGitHub([]);
    const r = reader(["Me", "my-org"], gh.runner);
    assert.equal(await r.owns("me/x"), true);
    assert.equal(await r.owns("my-org/x"), true);
    assert.equal(await r.owns("someone-else/x"), false);
    assert.deepEqual(gh.calls, []);
  });

  test("matches the repositories listed to clear everything by full name, ignoring case", () => {
    const r = reader(["o"], fakeGitHub([]).runner, ["O/Project"]);
    assert.equal(r.clearsAll("o/project"), true);
    assert.equal(r.clearsAll("o/project-two"), false);
    assert.equal(r.clearsAll("other/project"), false);
    assert.equal(reader(["o"]).clearsAll("o/project"), false);
  });

  test("a failed login lookup is retried rather than remembered", async () => {
    let fail = true;
    const runner: Runner = async () => {
      if (fail) { fail = false; throw new Error("gh: timeout"); }
      return { stdout: JSON.stringify({ login: "me" }) };
    };
    const r = reader([], runner);
    await assert.rejects(r.login(), /timeout/);
    assert.equal(await r.login(), "me");
  });
});

describe("personMentions", () => {
  const by = (type: string, body: string) => ({ user: { login: "someone", type }, body });

  test("another person's comment or review that mentions the reader", () => {
    assert.equal(personMentions([by("User", "@me look")], "me", "o/r"), true);
    assert.equal(personMentions([by("User", "cc @ME")], "me", "o/r"), true);
  });

  test("a mention of a team counts in its organization's repositories, a package's scope does not", () => {
    assert.equal(personMentions([by("User", "@org/maintainers")], "me", "Org/r"), true);
    assert.equal(personMentions([by("User", "from the installed @playwright/test version")], "me", "org/r"), false);
  });

  test("a bot's mention, the reader's own, another login that starts like the reader's, or no mention, does not", () => {
    assert.equal(personMentions([
      by("Bot", "thanks @me"), by("User", "ask @me-bot"), by("User", "write to x@me.com"),
      by("User", "see https://x.test/@me"), by("User", "looks fine"), { user: null, body: null },
      { user: { login: "me", type: "User" }, body: "agent note for @me" },
    ], "me", "o/r"), false);
  });
});

describe("answeredSince", () => {
  test("only another person's comment at or after the close counts", () => {
    assert.equal(answeredSince([comment("someone", CLOSED)], "me", CLOSED), true);
    assert.equal(answeredSince([comment("someone", "2026-10-19T11:59:59Z")], "me", CLOSED), false);
    assert.equal(answeredSince([comment("me", "2026-10-19T13:00:00Z"), comment("vercel[bot]", "2026-10-19T13:00:00Z")], "me", CLOSED), false);
  });

  test("a comment without a readable date counts, so the thread is kept", () => {
    assert.equal(answeredSince([{ user: { login: "someone", type: "User" }, body: "?" }], "me", CLOSED), true);
  });
});

describe("sweep", () => {
  test("clears Renovate threads and keeps a person's pull request", async () => {
    const gh = fakeGitHub([thread("1"), thread("2"), thread("3", { reason: "review_requested" })], {
      "repos/o/r/pulls/1": pr("renovate[bot]"), "repos/o/r/pulls/2": pr("someone"), "repos/o/r/pulls/3": pr("renovate[bot]"),
    });
    const lines: string[] = [];
    const report = await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: (l) => lines.push(l) });
    assert.deepEqual(gh.deleted, ["1", "3"]);
    assert.deepEqual(report.cleared.map((t) => t.id), ["1", "3"]);
    assert.match(lines[0]!, /^cleared o\/r PullRequest 1 \(subscribed\)/);
  });

  test("clears automated releases and keeps the rest", async () => {
    const gh = fakeGitHub([release("10"), release("11"), release("12")], {
      ...releaseRoutes("10", actions, [pr("renovate[bot]")]),
      ...releaseRoutes("11", actions, [pr("someone")]),
      ...releaseRoutes("12", actions, [pr("me")]),
    });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["10", "12"]);
    assert.equal(gh.calls.filter((c) => c === "user").length, 1, "the reader is looked up once per run");
  });

  test("lists read threads too, since opening a pull request does not remove it from the inbox", async () => {
    const gh = fakeGitHub([]);
    const seen: string[] = [];
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: async (e) => { seen.push(e); return changed("", {}); }, runner: gh.runner });
    assert.match(seen[0]!, /all=true/);
    assert.match(gh.calls[0]!, /^notifications\?all=true/);
  });

  test("a mention on a Renovate pull request stays", async () => {
    const gh = fakeGitHub([thread("1", { reason: "mention" })], { "repos/o/r/pulls/1": pr("renovate[bot]") });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, []);
  });

  test("a mention stays when the thread is listed again without it", async () => {
    const gh = fakeGitHub([thread("1", { reason: "mention" }), thread("1")], { "repos/o/r/pulls/1": pr("renovate[bot]") });
    await sweep({ owners: ["o"], state: {}, now: Date.parse(UPDATED), fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, []);
  });

  test("a release-please pull request is cleared despite the mention in its changelog", async () => {
    const gh = fakeGitHub([thread("5", { reason: "mention" })], {
      "repos/o/r/pulls/5": releasePleasePr,
      "repos/o/r/issues/5/comments": [], "repos/o/r/pulls/5/reviews": [], "repos/o/r/pulls/5/comments": [],
    });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"]);
  });

  test("an automated release whose notes credit the reader is still cleared", async () => {
    const gh = fakeGitHub([{ ...release("10"), reason: "mention" }], releaseRoutes("10", actions, [releasePleasePr]));
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["10"]);
  });

  test("threads outside the listed owners' repositories stay, Renovate's included", async () => {
    const gh = fakeGitHub([thread("5"), thread("6")], { "repos/o/r/pulls/5": releasePleasePr, "repos/o/r/pulls/6": pr("renovate[bot]") });
    await sweep({ state: {}, now: 0, owners: ["mine"], fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, []);
    assert.deepEqual(gh.lookups(), []);
  });

  test("a mentioned release-please pull request deleted meanwhile is cleared", async () => {
    const gh = fakeGitHub([thread("5", { reason: "mention" })], { "repos/o/r/pulls/5": releasePleasePr });
    await sweep({ state: {}, now: 0, owners: ["o"], fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"]);
  });

  test("a mentioned closed pull request of the reader's reads its comments once", async () => {
    const gh = fakeGitHub([thread("5", { reason: "mention" })], { "repos/o/r/pulls/5": ownClosed, ...commentRoutes([]) });
    await sweep({ state: {}, now: 0, owners: ["o"], fetch: changed, runner: gh.runner, log: quiet });
    assert.equal(gh.lookups().filter((c) => c.includes("/comments") || c.includes("/reviews")).length, 3);
  });

  test("the reader's closed pull request is cleared despite a review bot's mention", async () => {
    const gh = fakeGitHub([thread("5", { reason: "mention" })], {
      "repos/o/r/pulls/5": ownClosed,
      ...commentRoutes([comment("chatgpt-codex-connector[bot]", "2026-10-19T11:00:00Z", "@me review done")]),
    });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"]);
  });

  test("the reader's closed pull request where a person mentioned the reader stays", async () => {
    const gh = fakeGitHub([thread("5", { reason: "mention" })], {
      "repos/o/r/pulls/5": ownClosed,
      ...commentRoutes([comment("someone", "2026-10-19T11:00:00Z", "@me why this way?")]),
    });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, []);
  });

  test("a prune pull request is cleared despite a review bot's mention", async () => {
    const gh = fakeGitHub([thread("5", { reason: "mention" })], {
      "repos/o/r/pulls/5": prunePr,
      ...commentRoutes([comment("coderabbitai[bot]", "2026-10-19T11:00:00Z", "@me review done")]),
    });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"]);
  });

  test("a closed prune pull request is cleared despite a person's comment after the close", async () => {
    const gh = fakeGitHub([thread("5")], {
      "repos/o/r/pulls/5": { ...prunePr, state: "closed", closed_at: CLOSED },
      ...commentRoutes([comment("someone", "2026-10-19T12:01:00Z", "looks fine")]),
    });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"]);
  });

  test("a prune pull request where a person mentions the reader stays", async () => {
    const gh = fakeGitHub([thread("5", { reason: "mention" })], {
      "repos/o/r/pulls/5": prunePr,
      ...commentRoutes([comment("someone", "2026-10-19T11:00:00Z", "@me is this safe?")]),
    });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, []);
  });

  test("a release-please pull request where a person mentions the reader stays", async () => {
    const gh = fakeGitHub([thread("5", { reason: "mention" })], {
      "repos/o/r/pulls/5": releasePleasePr,
      "repos/o/r/issues/5/comments": [{ user: { type: "User" }, body: "@me can this ship?" }],
      "repos/o/r/pulls/5/reviews": [], "repos/o/r/pulls/5/comments": [],
    });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, []);
  });

  test("a release-please pull request without a mention is cleared without reading its comments", async () => {
    const gh = fakeGitHub([thread("5")], { "repos/o/r/pulls/5": releasePleasePr });
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"]);
    assert.deepEqual(gh.lookups(), [`${API}repos/o/r/pulls/5`]);
  });

  test("a thread stays protected after a mention even when a later event changes its reason", async () => {
    const routes = { "repos/o/r/pulls/1": pr("renovate[bot]") };
    const mentioned = fakeGitHub([thread("1", { reason: "mention" })], routes);
    const first = await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: mentioned.runner, log: quiet });
    const rebased = fakeGitHub([thread("1", { reason: "subscribed", updated_at: "2026-10-19T13:05:00Z" })], routes);
    await sweep({ owners: ["o"], state: first.state, now: 60_000, fetch: changed, runner: rebased.runner, log: quiet });
    assert.deepEqual(rebased.deleted, []);
  });

  test("listing or looking up an unchanged thread again does not renew its mention", async () => {
    const day = 86_400_000;
    const at = Date.parse(UPDATED);
    const routes = { "repos/o/r/pulls/1": pr("renovate[bot]") };
    const first = await sweep({ owners: ["o"], state: {}, now: at, fetch: changed, runner: fakeGitHub([thread("1", { reason: "mention" })], routes).runner, log: quiet });
    // A failed lookup, a reset or an upgrade can leave the thread without a decision.
    for (const decided of [first.state.decided ?? {}, {}]) {
      const unchanged = fakeGitHub([thread("1", { reason: "mention" })], routes);
      const later = await sweep({ owners: ["o"], state: { ...first.state, decided }, now: at + 89 * day, fetch: changed, runner: unchanged.runner, log: quiet });
      const rebased = fakeGitHub([thread("1", { updated_at: new Date(at + 91 * day).toISOString() })], routes);
      await sweep({ owners: ["o"], state: later.state, now: at + 91 * day, fetch: changed, runner: rebased.runner, log: quiet });
      assert.deepEqual(rebased.deleted, ["1"]);
    }
  });

  test("a mention stops protecting a thread after 90 days", async () => {
    const gh = fakeGitHub([thread("1")], { "repos/o/r/pulls/1": pr("renovate[bot]") });
    await sweep({ owners: ["o"], state: { mentioned: { "1": 0 } }, now: 91 * 86_400_000, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["1"]);
  });

  test("a thread already cleared is not looked up again until it changes", async () => {
    const routes = { "repos/o/r/pulls/1": pr("renovate[bot]") };
    const gh = fakeGitHub([thread("1")], routes);
    const first = await sweep({ owners: ["o"], state: {}, now: Date.parse(UPDATED), fetch: changed, runner: gh.runner, log: quiet });
    const before = gh.lookups().length;
    await sweep({ owners: ["o"], state: first.state, now: Date.parse(UPDATED) + 60_000, fetch: changed, runner: gh.runner, log: quiet });
    assert.equal(gh.lookups().length, before);
    const updated = fakeGitHub([thread("1", { updated_at: "2026-10-19T13:02:00Z" })], routes);
    await sweep({ owners: ["o"], state: first.state, now: Date.parse(UPDATED) + 120_000, fetch: changed, runner: updated.runner, log: quiet });
    assert.deepEqual(updated.deleted, ["1"]);
  });

  test("a thread that was kept is not looked up again until it changes", async () => {
    const gh = fakeGitHub([thread("2")], { "repos/o/r/pulls/2": pr("someone") });
    const first = await sweep({ owners: ["o"], state: {}, now: Date.parse(UPDATED), fetch: changed, runner: gh.runner, log: quiet });
    const before = gh.lookups().length;
    await sweep({ owners: ["o"], state: first.state, now: Date.parse(UPDATED) + 60_000, fetch: changed, runner: gh.runner, log: quiet });
    assert.equal(gh.lookups().length, before);
    assert.deepEqual(gh.deleted, []);
  });

  test("clears the reader's pull request merged long after the last notification it delivered", async () => {
    const opened = { ...pr("me"), state: "open", closed_at: null };
    const commented = "2026-11-09T16:03:10Z";
    const t0 = Date.parse(commented) + 30_000;
    const first = fakeGitHub([thread("5", { updated_at: commented })], { "repos/o/r/pulls/5": opened });
    const kept = await sweep({ owners: ["o"], state: {}, now: t0, fetch: changed, runner: first.runner, log: quiet });
    assert.deepEqual(first.deleted, [], "an open pull request of the reader's stays");
    // Something else arrives a quarter of an hour later, then the reader merges.
    const other = thread("6", { updated_at: "2026-11-09T16:15:00Z", subject: { type: "Issue", title: "t", url: `${API}repos/o/r/issues/6` } });
    const between = fakeGitHub([thread("5", { updated_at: commented }), other], { "repos/o/r/pulls/5": opened });
    const later = await sweep({ owners: ["o"], state: kept.state, now: Date.parse("2026-11-09T16:15:30Z"), fetch: changed, runner: between.runner, log: quiet });
    const merged = thread("5", { updated_at: "2026-11-09T16:17:01Z" });
    const gh = fakeGitHub([merged, other], { "repos/o/r/pulls/5": { ...ownClosed, closed_at: "2026-11-09T16:16:40Z" }, ...commentRoutes([]) }, { "5": commented });
    await sweep({ owners: ["o"], state: later.state, now: Date.parse("2026-11-09T16:17:30Z"), fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"]);
  });

  test("every listing covers the whole inbox and forgets decisions on threads no longer listed", async () => {
    const gh = fakeGitHub([thread("1")]);
    const report = await sweep({ owners: ["o"], state: { decided: { gone: UPDATED, "1": UPDATED } }, now: 0, fetch: changed, runner: gh.runner });
    assert.deepEqual(gh.calls, ["notifications?all=true&per_page=50"]);
    assert.deepEqual(report.state.decided, { "1": UPDATED });
  });

  test("an inbox whose ETag did not change costs no listing", async () => {
    const gh = fakeGitHub([thread("1")], { "repos/o/r/pulls/1": pr("someone") });
    const fetch = stableInbox;
    const first = await sweep({ owners: ["o"], state: {}, now: 0, fetch, runner: gh.runner, log: quiet });
    const before = gh.calls.length;
    await sweep({ owners: ["o"], state: first.state, now: 60_000, fetch, runner: gh.runner, log: quiet });
    assert.equal(gh.calls.length, before, "nothing listed or looked up");
  });

  test("a pull request merged without changing the ETag is cleared at the next full listing", async () => {
    const minute = 60_000;
    const t0 = Date.parse("2026-11-09T16:03:40Z");
    const fetch = stableInbox;
    const open = fakeGitHub([thread("5", { updated_at: "2026-11-09T16:03:10Z" })], { "repos/o/r/pulls/5": { ...pr("me"), state: "open", closed_at: null } });
    let state = (await sweep({ owners: ["o"], state: {}, now: t0, fetch, runner: open.runner, log: quiet })).state;
    // The reader merges at 16:16:40. That delivers nothing, so the first page and its ETag stay.
    const merged = fakeGitHub([thread("5", { updated_at: "2026-11-09T16:17:01Z" })], { "repos/o/r/pulls/5": { ...ownClosed, closed_at: "2026-11-09T16:16:40Z" }, ...commentRoutes([]) }, { "5": "2026-11-09T16:03:10Z" });
    for (let m = 1; m < 15; m++) state = (await sweep({ owners: ["o"], state, now: t0 + m * minute, fetch, runner: merged.runner, log: quiet })).state;
    assert.deepEqual(merged.calls, [], "nothing listed while the ETag holds");
    await sweep({ owners: ["o"], state, now: t0 + 15 * minute, fetch, runner: merged.runner, log: quiet });
    assert.deepEqual(merged.deleted, ["5"]);
  });

  test("a changed first page without an ETag makes the next poll unconditional", async () => {
    const gh = fakeGitHub([]);
    const noTag: Fetch = async () => response(200, { "X-Poll-Interval": "60" });
    const report = await sweep({ state: { etag, listedAt: 0 }, now: 60_000, fetch: noTag, runner: gh.runner, log: quiet });
    assert.equal(report.state.etag, undefined);
  });

  test("a 304 lists nothing and keeps what was decided before", async () => {
    const gh = fakeGitHub([thread("1")]);
    const seen: Record<string, string>[] = [];
    const notModified: Fetch = async (_e, headers) => { seen.push(headers); return response(304, { "X-Poll-Interval": "60" }); };
    const state = { etag, listedAt: 0, decided: { "1": UPDATED } };
    const report = await sweep({ state, now: 1_000, fetch: notModified, runner: gh.runner });
    assert.deepEqual(seen, [{ "If-None-Match": etag }]);
    assert.equal(gh.calls.length, 0);
    assert.deepEqual(report.state, { ...state, nextPollAt: 61_000, clearAllRepos: [] });
  });

  test("the first poll is unconditional", async () => {
    const seen: Record<string, string>[] = [];
    const gh = fakeGitHub([]);
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: async (_e, h) => { seen.push(h); return changed("", {}); }, runner: gh.runner });
    assert.deepEqual(seen, [{}]);
  });

  test("waits out a poll interval GitHub raised", async () => {
    const gh = fakeGitHub([]);
    const slow: Fetch = async () => response(200, { "Last-Modified": lastModified, "X-Poll-Interval": "300" });
    const first = await sweep({ owners: ["o"], state: {}, now: 0, fetch: slow, runner: gh.runner });
    assert.equal(first.state.nextPollAt, 300_000);
    let fetched = false;
    const second = await sweep({ owners: ["o"], state: first.state, now: 120_000, fetch: async () => { fetched = true; return slow("", {}); }, runner: gh.runner });
    assert.equal(fetched, false);
    assert.equal(second.polled, false);
    assert.deepEqual(second.state, first.state);
  });

  test("a dry run lists what it would clear and marks nothing", async () => {
    const gh = fakeGitHub([thread("1")], { "repos/o/r/pulls/1": pr("renovate[bot]") });
    const lines: string[] = [];
    const report = await sweep({ owners: ["o"], state: {}, now: 0, dryRun: true, fetch: changed, runner: gh.runner, log: (l) => lines.push(l) });
    assert.deepEqual(gh.deleted, []);
    assert.equal(report.cleared.length, 1);
    assert.match(lines[0]!, /^would clear/);
  });

  test("a failed lookup is reported and the other threads are still cleared", async () => {
    const gh = fakeGitHub([thread("1"), thread("2")], {
      "repos/o/r/pulls/1": new Error("gh: Bad credentials (HTTP 401)"), "repos/o/r/pulls/2": pr("renovate[bot]"),
    });
    const report = await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["2"]);
    assert.equal(report.errors.length, 1);
    assert.match(report.errors[0]!, /^o\/r PR 1: .*401/);
    assert.equal(report.state.decided?.["1"], undefined, "retried on the next listing");
  });

  test("in a repository listed to clear everything, mentions, review requests, issues and CI threads are cleared", async () => {
    const gh = fakeGitHub([
      thread("1", { reason: "mention" }),
      thread("2", { reason: "review_requested" }),
      thread("3", { reason: "author", subject: { type: "Issue", title: "t", url: `${API}repos/o/r/issues/3` } }),
      thread("4", { reason: "ci_activity", subject: { type: "CheckSuite", title: "CI failed", url: null } }),
      thread("5", { repository: { full_name: "o/other" }, subject: { type: "Issue", title: "t", url: `${API}repos/o/other/issues/5` } }),
      thread("6", { repository: { full_name: "x/r" } }),
    ]);
    const lines: string[] = [];
    await sweep({ owners: ["o"], clearAll: ["o/r", "x/r"], state: {}, now: 0, fetch: changed, runner: gh.runner, log: (l) => lines.push(l) });
    assert.deepEqual(gh.deleted, ["1", "2", "3", "4"]);
    assert.deepEqual(gh.lookups(), [], "a listed repository needs no lookups, the others' threads here need none either");
    assert.equal(lines[3], "cleared o/r CheckSuite - (ci_activity) CI failed");
  });

  test("a newly listed repository starts one full listing that keeps the mentions", async () => {
    const gh = fakeGitHub([thread("1")]);
    const state = { etag, listedAt: 0, nextPollAt: 30_000, decided: { "1": UPDATED }, mentioned: { "9": 0 }, clearAllRepos: ["o/old"] };
    const seen: Record<string, string>[] = [];
    const fetch: Fetch = async (e, h) => { seen.push(h); return changed(e, h); };
    const early = await sweep({ owners: ["o"], clearAll: ["o/old", "O/R"], state, now: 0, fetch, runner: gh.runner });
    assert.equal(early.polled, false, "the poll interval GitHub asked for still holds");
    const report = await sweep({ owners: ["o"], clearAll: ["o/old", "O/R"], state: early.state, now: 60_000, fetch, runner: gh.runner, log: quiet });
    assert.deepEqual(seen, [{}], "the first request is unconditional");
    assert.deepEqual(gh.deleted, ["1"], "a thread decided before is decided again");
    assert.deepEqual(report.state.mentioned, { "9": 0 });
    assert.deepEqual(report.state.clearAllRepos, ["o/old", "o/r"]);
  });

  test("a thread in a listed repository that could not be decided is decided at the next poll, changed inbox or not", async () => {
    const mine = thread("1", { repository: { full_name: "me/r" } });
    const issue = thread("2", { subject: { type: "Issue", title: "t", url: `${API}repos/o/r/issues/2` } });
    const failing = fakeGitHub([mine, issue], { user: new Error("gh: timeout") });
    const first = await sweep({ clearAll: ["me/r"], state: {}, now: 0, fetch: changed, runner: failing.runner, log: quiet });
    assert.equal(first.errors.length, 1, "without listed owners, ownership needs the reader's login");
    assert.deepEqual(first.state.decided, { "2": UPDATED }, "the decided thread is not looked up again");
    // GitHub answers 304 to a conditional request, as it would for an inbox that did not change.
    const unchanged: Fetch = async (_e, headers) => headers["If-None-Match"] ? response(304) : changed("", {});
    const recovered = fakeGitHub([mine, issue]);
    await sweep({ clearAll: ["me/r"], state: first.state, now: 60_000, fetch: unchanged, runner: recovered.runner, log: quiet });
    assert.deepEqual(recovered.deleted, ["1"]);
  });

  test("an unchanged or shorter list of repositories keeps the state", async () => {
    for (const clearAll of [["o/r", "o/old"], ["o/r"]]) {
      const gh = fakeGitHub([thread("1")]);
      const state = { etag, decided: { "1": UPDATED }, clearAllRepos: ["o/old", "o/r"] };
      const report = await sweep({ owners: ["o"], clearAll, state, now: 60_000, fetch: changed, runner: gh.runner, log: quiet });
      assert.deepEqual(gh.lookups(), [], "the thread decided before is not looked up again");
      assert.deepEqual(gh.deleted, []);
      assert.deepEqual(report.state.decided, { "1": UPDATED });
    }
  });

  test("an unexpected status fails the run", async () => {
    const gh = fakeGitHub([]);
    await assert.rejects(sweep({ owners: ["o"], state: {}, now: 0, fetch: async () => response(500), runner: gh.runner }), /500/);
  });
});

describe("contributions", () => {
  const ASKED = "2026-10-19T12:30:00Z";
  const LATER = "2026-10-19T12:45:00Z";
  const publicRepo = { repository: { full_name: "o/r", private: false } };
  const issueThread = (over: Partial<Thread> = {}) => thread("5", {
    reason: "author", subject: { type: "Issue", title: "Issue 5", url: `${API}repos/o/r/issues/5` }, ...publicRepo, ...over,
  });
  const issue = (login: string, state = "open", type = "User") => ({ user: { login, type }, state });
  const bot = (body: string, at = LATER) => comment("github-actions[bot]", at, body);
  /** What becomes of a thread: null when it is not a handled contribution, else whether a person waits. */
  const waits = async (t: Thread, routes: Record<string, unknown>, on = true) => {
    const classified = await classify(t, me(true, false, on ? ["contributions"] : []), fakeGitHub([], routes).runner);
    return classified && (classified.origin === "contribution" ? classified.waiting : classified.origin);
  };
  const onIssue = (comments: unknown[], opened: unknown = issue("me"), rest: Record<string, unknown> = {}) =>
    waits(issueThread(), { "repos/o/r/issues/5": opened, "repos/o/r/issues/5/comments": comments, ...rest });
  const onPull = (pull: unknown, issueComments: unknown[] = [], reviews: unknown[] = []) =>
    waits(thread("5", publicRepo), { "repos/o/r/pulls/5": pull, ...commentRoutes(issueComments, reviews) });

  test("a claim the workflow answered does not wait", async () => {
    assert.equal(await onIssue([]), false);
    for (const claim of ["/take", "I can do this.\n\n/take", "/ take with a plan", "/untake"]) {
      assert.equal(await onIssue([comment("someone", ASKED, claim), bot("@Someone Thanks, this issue is now yours.")]), false, claim);
    }
    const hint = bot("<!-- claim-hint:someone -->\n@someone To claim this issue, comment `/take`.");
    assert.equal(await onIssue([comment("someone", ASKED, "Can I take this?"), hint]), false);
  });

  test("a claim nobody answered, or one the workflow hands to the reader, waits", async () => {
    const claim = comment("someone", ASKED, "/take");
    assert.equal(await onIssue([claim]), true, "no answer yet");
    assert.equal(await onIssue([claim, bot("@other Thanks, this issue is now yours.")]), true, "someone else was answered");
    assert.equal(await onIssue([bot("@someone Thanks.", CLOSED), claim]), true, "the answer came before the claim");
    assert.equal(await onIssue([claim, bot("@someone This isn't open for contributions yet. me will get back to you here.")]), true);
    assert.equal(await onIssue([claim, bot("@someone Pick another: https://github.com/me/r/issues")]), false, "a link is not a hand-over");
    assert.equal(await onIssue([claim], issue("me", "closed")), false, "a closed issue has nothing left to claim");
  });

  test("a question waits, also beside a claim or below a reminder, until the reader answers", async () => {
    const question = comment("someone", ASKED, "Should this also cover Windows?");
    assert.equal(await onIssue([question]), true);
    assert.equal(await onIssue([question], issue("me", "closed")), true);
    assert.equal(await onIssue([question, bot("<!-- claim-reminder:someone -->\n@someone Are you still working on this?")]), true);
    assert.equal(await onIssue([comment("someone", ASKED, "/take\nShould it cover Windows?"), bot("@someone Yours.")]), true);
    assert.equal(await onIssue([question, comment("me", LATER, "Yes.")]), false);
    assert.equal(await onIssue([comment("me", CLOSED, "Note"), question]), true, "the reader's earlier comment is no answer");
  });

  test("a claim answer settles neither another question nor an earlier comment", async () => {
    const hint = bot("<!-- claim-hint:someone -->\n@someone To claim this issue, comment `/take`.");
    const ask = comment("someone", "2026-10-19T12:35:00Z", "Can I take this?");
    assert.equal(await onIssue([comment("someone", ASKED, "Should this support Windows?"), ask, hint]), true);
    assert.equal(await onIssue([comment("someone", ASKED, "I can work on this, but the test fails."), ask, hint]), true);
    for (const body of ["Can I take this? Should it support Windows?", "Can I take this, and should this support Windows?"]) {
      assert.equal(await onIssue([comment("someone", ASKED, body), hint]), true, body);
    }
    const assigned = bot("@someone Thanks, this issue is now yours.");
    assert.equal(await onIssue([comment("someone", ASKED, "/take\nWhich approach should I take for this issue?"), assigned]), true);
    assert.equal(await onIssue([comment("someone", ASKED, "/untake\nHi @me, can you take this?"), bot("@someone Thanks.")]), true);
    for (const body of ["Could I work on this one? I'd add a test.", "Hi @me, could you please assign this issue to me?", "Can you assign me to this?"]) {
      assert.equal(await onIssue([comment("someone", ASKED, body), hint]), false, body);
      assert.equal(await onIssue([comment("someone", ASKED, `${body}\n\n/take`), assigned]), false, body);
    }
  });

  test("a thumbs up from the reader, and from nobody else, counts as the answer", async () => {
    const url = `${API}repos/o/r/issues/comments/7`;
    const thanks = { ...comment("someone", ASKED, "Thank you"), url, reactions: { "+1": 1 } };
    const reactions = (login: string) => ({ "repos/o/r/issues/comments/7/reactions": [{ user: { login } }] });
    assert.equal(await onIssue([thanks], issue("me"), reactions("me")), false);
    assert.equal(await onIssue([thanks], issue("me"), reactions("someone")), true);
  });

  test("somebody else's issue stays while it is open", async () => {
    assert.equal(await onIssue([], issue("someone")), null);
    assert.equal(await onIssue([], issue("ci[bot]", "open", "Bot")), null);
    assert.equal(await onIssue([], issue("someone", "closed")), false);
  });

  test("a contributor's open pull request waits only for a mention the reader has not answered", async () => {
    const open = { ...pr("someone"), state: "open", closed_at: null };
    assert.equal(await onPull(open, [comment("someone", ASKED, "Pushed the fix")]), false);
    assert.equal(await onPull(open, [comment("someone", ASKED, "@me which one?")]), true);
    assert.equal(await onPull(open, [comment("someone", ASKED, "@me which one?"), comment("me", LATER, "The first")]), false);
  });

  test("a mention in the description waits, and an approval without text does not answer it", async () => {
    const open = { ...pr("someone"), state: "open", closed_at: null, created_at: CLOSED, body: "@me should this support Windows?" };
    const approval = { user: { login: "me", type: "User" }, submitted_at: LATER, body: "" };
    assert.equal(await onPull(open), true);
    assert.equal(await onPull(open, [], [approval]), true);
    assert.equal(await onPull(open, [comment("me", LATER, "Yes")]), false);
    assert.equal(await onPull(open, [comment("me", CLOSED, "Same second")]), true);
  });

  test("a contributor's closed pull request waits for a comment after the close", async () => {
    const closed = { ...pr("someone"), state: "closed", closed_at: CLOSED };
    assert.equal(await onPull(closed, [comment("someone", "2026-10-19T11:00:00Z", "Ready")]), false);
    assert.equal(await onPull(closed, [comment("someone", ASKED, "This broke my setup")]), true);
    const review = { user: { login: "someone", type: "User" }, submitted_at: ASKED, body: "" };
    assert.equal(await onPull(closed, [], [review]), false, "a review without text asks nothing");
  });

  test("a bot's release of a contributor's pull request is cleared, a person's release stays", async () => {
    const releaseThread = { ...release("1"), ...publicRepo };
    assert.equal(await waits(releaseThread, releaseRoutes("1", actions, [pr("someone")])), "release");
    assert.equal(await waits(releaseThread, releaseRoutes("1", { login: "someone", type: "User" }, [pr("someone")])), null);
    assert.equal(await waits(releaseThread, releaseRoutes("1", actions, [])), null);
  });

  test("nothing changes in a private repository or with the setting off", async () => {
    const routes = {
      "repos/o/r/issues/5": issue("me"),
      "repos/o/r/pulls/5": { ...pr("someone"), state: "open" }, ...commentRoutes([]),
      ...releaseRoutes("5", actions, [pr("someone")]),
    };
    for (const t of [issueThread(), thread("5", publicRepo), { ...release("5"), ...publicRepo }]) {
      assert.notEqual(await waits(t, routes), null, `${t.subject.type} is cleared otherwise`);
      assert.equal(await waits(t, routes, false), null, t.subject.type);
      assert.equal(await waits({ ...t, repository: { full_name: "o/r", private: true } }, routes), null, t.subject.type);
      assert.equal(await waits({ ...t, repository: { full_name: "o/r" } }, routes), null, "unknown visibility counts as private");
    }
  });

  test("a waiting thread is looked up again after 15 minutes and cleared once answered", async () => {
    const question = comment("someone", ASKED, "Does it cover Windows?");
    const routes = (comments: unknown[]) => ({ "repos/o/r/issues/5": issue("me"), "repos/o/r/issues/5/comments": comments });
    const run = async (state: SweepState, now: number, comments: unknown[]) => {
      const gh = fakeGitHub([issueThread()], routes(comments));
      const report = await sweep({ owners: ["o"], rules: ["contributions"], state, now, fetch: changed, runner: gh.runner, log: quiet });
      return { ...gh, state: report.state };
    };
    const first = await run({}, 0, [question]);
    assert.deepEqual([first.deleted, first.state.waiting], [[], { "5": 0 }]);
    const early = await run(first.state, 60_000, [question]);
    assert.deepEqual(early.lookups(), [], "not on every poll");
    // The reader's answer leaves the thread's updated_at as it was.
    const answered = await run(early.state, 15 * 60_000, [question, comment("me", LATER, "Yes")]);
    assert.deepEqual([answered.deleted, answered.state.waiting], [["5"], {}]);
  });

  test("a waiting thread is due on its own time, even when the inbox did not change", async () => {
    const gh = fakeGitHub([issueThread()], { "repos/o/r/issues/5": issue("me"), "repos/o/r/issues/5/comments": [] });
    const state = { etag, listedAt: 14 * 60_000, decided: { "5": UPDATED }, waiting: { "5": 0 }, clearAllRepos: [], rules: ["contributions"] satisfies Rule[] };
    await sweep({ owners: ["o"], rules: ["contributions"], state, now: 15 * 60_000, fetch: stableInbox, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"]);
  });

  test("turning the setting on decides old threads again, once", async () => {
    const gh = fakeGitHub([issueThread()], { "repos/o/r/issues/5": issue("me"), "repos/o/r/issues/5/comments": [] });
    const options = { owners: ["o"], rules: ["contributions"] satisfies Rule[], fetch: changed, runner: gh.runner, log: quiet };
    const first = await sweep({ ...options, state: { etag, decided: { "5": UPDATED }, clearAllRepos: [] }, now: 0 });
    assert.deepEqual(gh.deleted, ["5"]);
    const second = await sweep({ ...options, state: first.state, now: 60_000 });
    assert.deepEqual(gh.deleted, ["5"]);
    const off = await sweep({ ...options, rules: [], state: second.state, now: 120_000 });
    assert.equal(off.state.rules, undefined, "turning it on again later starts over");
  });

  test("looks up at most five threads at a time and clears them before the next five", async () => {
    const threads = Array.from({ length: 12 }, (_, i) => thread(String(i + 1)));
    const listed = [...threads, threads[0]!]; // The first one again, as when it moves between pages.
    const gh = fakeGitHub(listed, Object.fromEntries(threads.map((t) => [`repos/o/r/pulls/${t.id}`, pr("renovate[bot]")])));
    let running = 0;
    let most = 0;
    const runner: Runner = async (cmd, args) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      try { return await gh.runner(cmd, args); } finally { running--; }
    };
    await sweep({ owners: ["o"], state: {}, now: 0, fetch: changed, runner, log: quiet });
    assert.equal(most, 5);
    assert.equal(gh.deleted.length, 12);
    assert.ok(gh.calls.indexOf("DELETE notifications/threads/5") < gh.calls.findIndex((c) => c.endsWith("/pulls/6")));
  });
});

describe("pull requests elsewhere", () => {
  const EARLY = "2026-10-19T12:30:00Z";
  const LATE = "2026-10-19T12:45:00Z";
  const elsewhere = thread("5", { repository: { full_name: "o/r", private: false } });
  const own = { ...pr("me"), head: { ref: "fix", sha: "new" }, state: "open", closed_at: null, body: "" };
  const merged = { ...own, state: "closed", closed_at: EARLY, merged_at: EARLY };
  const review = (login: string, state: string, commit_id: string, at: string, body = "") =>
    ({ ...comment(login, at, body), state, commit_id });
  /** What becomes of the thread: null when the rule leaves it alone, else whether it waits. */
  const waits = async (pull: unknown, comments: unknown[] = [], reviews: unknown[] = [], rest: Record<string, unknown> = {},
    t = elsewhere, r = me(false, false, ["elsewhere"])) => {
    const gh = fakeGitHub([], { "repos/o/r/pulls/5": pull, ...commentRoutes(comments, reviews), ...rest });
    const classified = await classify(t, r, gh.runner);
    return classified && classified.waiting;
  };

  test("the reader's own waits for an answer to a person or to a bot that mentions them", async () => {
    const answer = comment("me", LATE, "Done");
    assert.equal(await waits(own), false);
    for (const asked of [comment("someone", EARLY, "Please add a test"), comment("cla[bot]", EARLY, "@me please sign the agreement")]) {
      assert.equal(await waits(own, [asked]), true, asked.body);
      assert.equal(await waits(own, [asked, answer]), false, asked.body);
      assert.equal(await waits(own, [comment("me", CLOSED, "Ready"), asked]), true, asked.body);
    }
    assert.equal(await waits(own, [comment("ci[bot]", EARLY, "Preview ready"), comment("codecov-commenter", EARLY, "Coverage 93%")]), false);
  });

  test("an approval waits only if it asks something, and a merge settles earlier comments", async () => {
    assert.equal(await waits(own, [], [review("someone", "APPROVED", "new", EARLY, "I verified it")]), false);
    assert.equal(await waits(own, [], [review("someone", "APPROVED", "new", EARLY, "Fine. Could you add a test?")]), true);
    assert.equal(await waits(merged, [comment("someone", CLOSED, "Will merge soon")]), false);
    assert.equal(await waits(merged, [comment("someone", LATE, "This broke the build")]), true);
  });

  test("the reader's own waits while a review of its latest commit requests changes", async () => {
    const request = review("reviewer[bot]", "CHANGES_REQUESTED", "new", EARLY);
    assert.equal(await waits(own, [], [request]), true);
    assert.equal(await waits(own, [comment("me", LATE, "I'd leave this")], [request]), false);
    assert.equal(await waits(own, [], [review("reviewer[bot]", "CHANGES_REQUESTED", "old", EARLY)]), false, "pushed since");
    assert.equal(await waits(own, [], [review("reviewer[bot]", "APPROVED", "new", LATE), request]), false, "approved since");
    assert.equal(await waits(own, [], [review("other", "APPROVED", "new", LATE), request]), true, "approved by someone else");
    assert.equal(await waits(merged, [], [request]), false);
  });

  test("the reader's own that someone else closed without merging stays", async () => {
    const closed = { ...own, state: "closed", closed_at: EARLY, merged_at: null };
    const closedBy = (login: string) => ({ "repos/o/r/issues/5": { closed_by: { login } } });
    assert.equal(await waits(closed, [], [], closedBy("someone")), null);
    assert.equal(await waits(closed, [], [], closedBy("me")), false);
  });

  test("another person's stays, also when all it does is credit the reader", async () => {
    const theirs = { ...own, user: { login: "someone", type: "User" }, body: "Thanks to @me for #4" };
    const mention = { ...elsewhere, reason: "mention" };
    assert.equal(await waits(theirs, [], [], {}, mention), null);
    assert.equal(await waits({ ...theirs, state: "closed", closed_at: EARLY, merged_at: EARLY }, [], [], {}, mention), null);
  });

  test("nothing changes with the setting off, in private repositories, in the reader's own, or for issues", async () => {
    assert.equal(await waits(own, [], [], {}, elsewhere, me(false, false, ["contributions"])), null);
    assert.equal(await waits(own, [], [], {}, elsewhere, me(true, false, ["elsewhere"])), null, "an open one in their own repository");
    assert.equal(await waits(own, [], [], {}, thread("5", { repository: { full_name: "o/r", private: true } })), null);
    const issue = { subject: { type: "Issue", title: "t", url: `${API}repos/o/r/issues/5` } };
    assert.equal(await waits(own, [], [], {}, { ...elsewhere, ...issue }), null);
  });

  test("a deleted pull request stays, another failure is an error", async () => {
    assert.equal(await waits(new Error("gh: Not Found (HTTP 404)")), null);
    await assert.rejects(waits(new Error("gh: Bad credentials (HTTP 401)")), /401/);
  });

  test("a kept mention from before the rule does not hold a thread that needs nothing", async () => {
    const mention = { ...elsewhere, reason: "mention", repository: { full_name: "x/r", private: false } };
    const routes = { "repos/o/r/pulls/5": own,
      "repos/x/r/issues/5/comments": [], "repos/o/r/pulls/5/reviews": [], "repos/o/r/pulls/5/comments": [] };
    const gh = fakeGitHub([mention], routes);
    await sweep({ owners: ["o"], rules: ["elsewhere"], state: { decided: { "5": UPDATED }, rules: ["contributions"] },
      now: Date.parse(UPDATED), fetch: changed, runner: gh.runner, log: quiet });
    assert.deepEqual(gh.deleted, ["5"], "turning a second rule on decides old threads again");
  });
});

describe("markDone", () => {
  test("refuses an id that is not a number, so nothing else can reach the DELETE", async () => {
    const gh = fakeGitHub([]);
    await assert.rejects(markDone("1/../../user", gh.runner), /Unexpected notification thread id/);
    assert.equal(gh.calls.length, 0);
  });
});

describe("sweep state", () => {
  test("round-trips through the state file", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "sweep-")), "nested", "notifications.json");
    saveSweepState({ etag, nextPollAt: 5, decided: { "1": UPDATED } }, file);
    assert.deepEqual(loadSweepState(file), { etag, nextPollAt: 5, decided: { "1": UPDATED } });
  });

  test("a missing or corrupt file starts fresh", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sweep-"));
    assert.deepEqual(loadSweepState(path.join(dir, "missing.json")), {});
    writeFileSync(path.join(dir, "bad.json"), "{not json");
    assert.deepEqual(loadSweepState(path.join(dir, "bad.json")), {});
    writeFileSync(path.join(dir, "array.json"), "[]");
    assert.deepEqual(loadSweepState(path.join(dir, "array.json")), {});
  });
});
