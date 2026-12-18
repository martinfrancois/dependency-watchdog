import test, { describe } from "node:test";
import assert from "node:assert/strict";

import { BATCH_SIZE, discoverRepos } from "./discovery.ts";
import type { Runner } from "./github.ts";

type Fixture = {
  archived?: boolean;
  fork?: boolean;
  private?: boolean;
  /** Paths present on the default branch. Only the root, .github and .gitlab are looked at. */
  files?: string[];
  /** package.json text, when there is one. */
  pkg?: string;
  truncated?: boolean;
  empty?: boolean;
  /** GitHub answers null for this repository, as for one that cannot be read. */
  unreadable?: boolean;
  /** Fields of the reply to replace, for answers GitHub should not give but might. */
  reply?: Record<string, unknown>;
};

/**
 * A fake gh that answers the two GraphQL queries discovery makes, and the account lookup. Listing
 * pages hold `pageSize` repositories each, mimicking `--paginate --slurp`.
 */
function fakeGitHub(owners: Record<string, Record<string, Fixture>>, { pageSize = 100, login = "me", dropFromListing = 0, repeatInListing = false } = {}) {
  const calls: string[][] = [];
  const field = (args: string[], name: string) =>
    args.find((a, i) => args[i - 1] === "-f" && a.startsWith(`${name}=`))?.slice(name.length + 1);
  const tree = (files: string[], dir: string) => {
    const entries = files.filter((f) => f.startsWith(dir) && !f.slice(dir.length).includes("/"))
      .map((f) => ({ name: f.slice(dir.length), type: "blob" }));
    const dirs = [...new Set(files.filter((f) => f.startsWith(dir) && f.slice(dir.length).includes("/"))
      .map((f) => f.slice(dir.length).split("/")[0]!))].map((name) => ({ name, type: "tree" }));
    return entries.length || dirs.length ? { entries: [...entries, ...dirs] } : null;
  };
  const runner: Runner = async (_cmd, args) => {
    calls.push(args);
    if (args[1] === "user") return { stdout: JSON.stringify({ login }) };
    const query = field(args, "query")!;
    if (query.includes("repositoryOwner")) {
      const owner = field(args, "owner")!;
      const repos = owners[owner];
      if (!repos) return { stdout: JSON.stringify([{ data: { repositoryOwner: null } }]) };
      const nodes = Object.entries(repos).map(([name, f]) => ({
        nameWithOwner: `${owner}/${name}`, isArchived: f.archived ?? false, isFork: f.fork ?? false, isPrivate: f.private ?? false,
      }));
      const shown = repeatInListing ? [nodes[0]!, ...nodes.slice(0, -1)] : nodes.slice(0, nodes.length - dropFromListing);
      const pages = [];
      for (let i = 0; i < Math.max(shown.length, 1); i += pageSize) {
        pages.push({ data: { repositoryOwner: { repositories: { totalCount: nodes.length, nodes: shown.slice(i, i + pageSize) } } } });
      }
      return { stdout: JSON.stringify(pages) };
    }
    const data: Record<string, unknown> = {};
    for (const [, alias, owner, name] of query.matchAll(/(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)) {
      const f = owners[owner!]![name!]!;
      const files = f.files ?? [];
      data[alias!] = f.unreadable ? null : {
        nameWithOwner: `${owner}/${name}`,
        isEmpty: f.empty ?? false,
        root: f.empty ? null : tree([...files, ...(f.pkg === undefined ? [] : ["package.json"])], "") ?? { entries: [] },
        github: tree(files, ".github/"),
        gitlab: tree(files, ".gitlab/"),
        pkg: f.pkg === undefined ? null : { text: f.pkg, isTruncated: f.truncated ?? false },
        ...f.reply,
      };
    }
    return { stdout: JSON.stringify({ data }) };
  };
  return { runner, calls };
}

const discover = (owners: Record<string, Record<string, Fixture>>, settings: { owners?: string[]; exclude?: string[] } = {}, options = {}) => {
  const gh = fakeGitHub(owners, options);
  return { gh, result: discoverRepos({ owners: Object.keys(owners), exclude: [], ...settings }, gh.runner) };
};

describe("discoverRepos", () => {
  test("finds every configuration location Renovate documents", async () => {
    // Renovate's lib/config/app-strings.ts, without package.json, which needs its contents.
    const documented = [
      "renovate.json", "renovate.jsonc", "renovate.json5",
      ".github/renovate.json", ".github/renovate.jsonc", ".github/renovate.json5",
      ".gitlab/renovate.json", ".gitlab/renovate.jsonc", ".gitlab/renovate.json5",
      ".renovaterc", ".renovaterc.json", ".renovaterc.jsonc", ".renovaterc.json5",
    ];
    const repos = Object.fromEntries(documented.map((file, i) => [`r${i}`, { files: [file, "README.md"] }]));
    const { result } = discover({ o: repos });
    assert.deepEqual((await result).repos, documented.map((_, i) => `o/r${i}`));
  });

  test("counts a package.json only when it has a renovate key", async () => {
    const { result } = discover({ o: {
      keyed: { pkg: JSON.stringify({ name: "x", renovate: { extends: ["config:recommended"] } }) },
      preset: { pkg: JSON.stringify({ renovate: "config:recommended" }) },
      plain: { pkg: JSON.stringify({ name: "x" }) },
      broken: { pkg: "{ not json" },
      nested: { files: ["web/renovate.json", "docs/.renovaterc"] },
      none: { files: ["README.md", ".github/workflows/ci.yml"] },
      empty: { empty: true },
    } });
    assert.deepEqual((await result).repos, ["o/keyed", "o/preset"]);
  });

  test("skips archived repositories and forks, and does not look inside them", async () => {
    const { gh, result } = discover({ o: {
      live: { files: ["renovate.json"] },
      archived: { archived: true, files: ["renovate.json"] },
      fork: { fork: true, files: ["renovate.json"] },
    } });
    assert.deepEqual((await result).repos, ["o/live"]);
    const looked = gh.calls.map((args) => args.join(" ")).join("\n");
    assert.doesNotMatch(looked, /name: "(archived|fork)"/);
  });

  test("skips a security advisory's temporary private fork, which GitHub does not mark as a fork", async () => {
    const { result } = discover({ o: {
      "app-ghsa-x854-cvjg-vx26": { private: true, files: ["renovate.json"] },
      "public-ghsa-x854-cvjg-vx26": { files: ["renovate.json"] },
      "private-app": { private: true, files: ["renovate.json"] },
    } });
    assert.deepEqual((await result).repos, ["o/public-ghsa-x854-cvjg-vx26", "o/private-app"]);
  });

  test("leaves out excluded repositories, ignoring case, without looking inside them", async () => {
    // Skip's package.json cannot be read, which would fail the run if Skip were looked at.
    const { gh, result } = discover({ o: { keep: { files: ["renovate.json"] }, Skip: { pkg: "{}", truncated: true } } }, { exclude: ["O/skip"] });
    assert.deepEqual(await result, { owners: ["o"], repos: ["o/keep"], excluded: ["o/Skip"] });
    assert.doesNotMatch(gh.calls.map((args) => args.join(" ")).join("\n"), /name: "Skip"/);
  });

  test("lists an owner named twice, in another case, once", async () => {
    const gh = fakeGitHub({ o: { r: { files: ["renovate.json"] } } });
    assert.deepEqual(await discoverRepos({ owners: ["o", "O"], exclude: [] }, gh.runner), { owners: ["o"], repos: ["o/r"], excluded: [] });
  });

  test("searches every owner, and the logged-in account when none are listed", async () => {
    const both = discover({ a: { x: { files: ["renovate.json"] } }, b: { y: { files: [".github/renovate.json5"] } } });
    assert.deepEqual((await both.result).repos, ["a/x", "b/y"]);
    const gh = fakeGitHub({ me: { mine: { files: ["renovate.json"] } } });
    assert.deepEqual(await discoverRepos({ owners: [], exclude: [] }, gh.runner), { owners: ["me"], repos: ["me/mine"], excluded: [] });
  });

  test("reads every page of the listing", async () => {
    const repos = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`r${i}`, { files: ["renovate.json"] }]));
    const { gh, result } = discover({ o: repos }, {}, { pageSize: 2 });
    assert.equal((await result).repos.length, 5);
    const listing = gh.calls.find((args) => args.some((a) => a.includes("repositoryOwner")))!;
    assert.ok(listing.includes("--paginate") && listing.includes("--slurp"));
    assert.ok(listing.some((a) => a.includes("$endCursor")));
  });

  test("looks repositories up in batches", async () => {
    const count = BATCH_SIZE * 2 + 1;
    const repos = Object.fromEntries(Array.from({ length: count }, (_, i) => [`r${i}`, { files: i % 2 ? ["renovate.json"] : [] }]));
    const { gh, result } = discover({ o: repos });
    assert.equal((await result).repos.length, BATCH_SIZE);
    assert.equal(gh.calls.filter((args) => args.some((a) => a.startsWith("query=query {"))).length, 3);
  });

  test("fails when the listing holds fewer repositories than GitHub counts", async () => {
    const { result } = discover({ o: { a: {}, b: {} } }, {}, { dropFromListing: 1 });
    await assert.rejects(result, /Listed 1 distinct of 2 repositories of o/);
  });

  test("fails when the listing repeats a repository in place of another", async () => {
    const { result } = discover({ o: { a: {}, b: {} } }, {}, { repeatInListing: true });
    await assert.rejects(result, /Listed 1 distinct of 2 repositories of o/);
  });

  test("fails when pages disagree on the count", async () => {
    const page = (totalCount: number, name: string) => ({ data: { repositoryOwner: { repositories: { totalCount, nodes: [{ nameWithOwner: name, isArchived: false, isFork: false, isPrivate: false }] } } } });
    const runner: Runner = async () => ({ stdout: JSON.stringify([page(3, "o/a"), page(2, "o/b")]) });
    await assert.rejects(discoverRepos({ owners: ["o"], exclude: [] }, runner), /Listed 2 distinct of 3 or 2/);
  });

  test("fails when GitHub lists something it then does not return", async () => {
    const cases: [Fixture, RegExp][] = [
      [{ files: ["README.md"], reply: { root: { entries: null } } }, /Could not read the root in o\/r/],
      [{ files: [".github/workflows/ci.yml"], reply: { github: null } }, /Could not read \.github in o\/r/],
      [{ files: [".gitlab/ci.yml"], reply: { gitlab: { entries: null } } }, /Could not read \.gitlab in o\/r/],
      [{ files: [".github/workflows/ci.yml"], reply: { github: {} } }, /Could not read \.github in o\/r/],
      [{ pkg: "{}", reply: { pkg: null } }, /Could not read package.json in o\/r/],
      [{ pkg: "{}", reply: { pkg: {} } }, /Could not read package.json in o\/r/],
      [{ pkg: "{}", reply: { pkg: { isTruncated: false } } }, /Could not read package.json in o\/r/],
    ];
    for (const [fixture, error] of cases) await assert.rejects(discover({ o: { r: fixture } }).result, error);
  });

  test("fails for an owner GitHub does not know", async () => {
    const gh = fakeGitHub({});
    await assert.rejects(discoverRepos({ owners: ["ghost"], exclude: [] }, gh.runner), /ghost was not found/);
  });

  test("fails when a repository cannot be read, rather than calling it unconfigured", async () => {
    await assert.rejects(discover({ o: { gone: { unreadable: true } } }).result, /Could not read o\/gone/);
    await assert.rejects(discover({ o: { big: { pkg: "{}", truncated: true } } }).result, /too large/);
  });

  test("fails on an API error or a reply with errors", async () => {
    const denied: Runner = async () => { throw new Error("Command failed: gh api graphql\ngh: Bad credentials (HTTP 401)"); };
    await assert.rejects(discoverRepos({ owners: ["o"], exclude: [] }, denied), /HTTP 401/);
    const partial: Runner = async () => ({ stdout: JSON.stringify([{ data: { repositoryOwner: null }, errors: [{ message: "rate limited" }] }]) });
    await assert.rejects(discoverRepos({ owners: ["o"], exclude: [] }, partial), /GraphQL: rate limited/);
  });

  test("fails when a repository's root is missing although it is not empty", async () => {
    const runner: Runner = async (_cmd, args) => args.some((a) => a.includes("repositoryOwner"))
      ? { stdout: JSON.stringify([{ data: { repositoryOwner: { repositories: { totalCount: 1, nodes: [{ nameWithOwner: "o/r", isArchived: false, isFork: false, isPrivate: false }] } } } }]) }
      : { stdout: JSON.stringify({ data: { r0: { nameWithOwner: "o/r", isEmpty: false, root: null, github: null, gitlab: null, pkg: null } } }) };
    await assert.rejects(discoverRepos({ owners: ["o"], exclude: [] }, runner), /Could not read the default branch in o\/r/);
  });
});
