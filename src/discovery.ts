import { defaultRunner, gh, graphql, type Runner } from "./github.ts";
import type { Settings } from "./types.ts";

/**
 * Where Renovate looks for a repository's configuration, in the order it looks. Copied from
 * `configFilePatterns` in Renovate's lib/config/app-strings.ts, which also generates the list in its
 * documentation. Its last entry, package.json with a "renovate" key, is handled separately because
 * it needs the file's contents rather than its presence.
 */
export const RENOVATE_CONFIG_FILES = [
  "renovate.json", "renovate.jsonc", "renovate.json5",
  ".github/renovate.json", ".github/renovate.jsonc", ".github/renovate.json5",
  ".gitlab/renovate.json", ".gitlab/renovate.jsonc", ".gitlab/renovate.json5",
  ".renovaterc", ".renovaterc.json", ".renovaterc.jsonc", ".renovaterc.json5",
] as const;

/**
 * Repositories looked up in one GraphQL request. Each costs four object lookups; 25 took up to five
 * seconds when measured, and GitHub ends a GraphQL request at ten.
 */
export const BATCH_SIZE = 20;

export type Discovery = {
  /** The accounts searched: the configured owners, or the authenticated account. */
  owners: string[];
  /** Repositories to watch, in the order GitHub listed them. */
  repos: string[];
  /** Repositories the "exclude" setting left out, looked at no further. */
  excluded: string[];
};

type Listed = { nameWithOwner: string; isArchived: boolean; isFork: boolean; isPrivate: boolean };
type ListPage = {
  data: { repositoryOwner: { repositories: { totalCount: number; nodes: Listed[] } } | null };
};
type Entry = { name: string; type: string };
/** `entries` is absent when the path is not a directory, and null when GitHub did not list it. */
type Tree = { entries?: Entry[] | null } | null;
type Contents = {
  nameWithOwner: string;
  isEmpty: boolean;
  root: Tree;
  github: Tree;
  gitlab: Tree;
  pkg: { text?: string | null; isTruncated?: boolean } | null;
};

const LIST = `query($owner: String!, $endCursor: String) {
  repositoryOwner(login: $owner) {
    repositories(first: 100, after: $endCursor, ownerAffiliations: OWNER, orderBy: {field: NAME, direction: ASC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { nameWithOwner isArchived isFork isPrivate }
    }
  }
}`;

const tree = (alias: string, dir: string) =>
  `${alias}: object(expression: ${JSON.stringify(`HEAD:${dir}`)}) { ... on Tree { entries { name type } } }`;

function contentsQuery(repos: string[]): string {
  const fields = `nameWithOwner isEmpty ${tree("root", "")} ${tree("github", ".github")} ${tree("gitlab", ".gitlab")}`
    + ` pkg: object(expression: "HEAD:package.json") { ... on Blob { text isTruncated } }`;
  return `query { ${repos.map((repo, i) => {
    const [owner, name] = repo.split("/");
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} }`;
  }).join(" ")} }`;
}

/**
 * A security advisory's temporary private fork, which GitHub names `repo-ghsa-xxxx-xxxx-xxxx` and
 * does not report as a fork. Status checks never run in one, so the branch checks cannot read it.
 * https://docs.github.com/en/code-security/tutorials/fix-reported-vulnerabilities/collaborate-in-a-fork
 */
const isAdvisoryFork = (repo: Listed) => repo.isPrivate && /-ghsa(-[a-z0-9]{4}){3}$/i.test(repo.nameWithOwner);

/** Every repository an account owns, or an error when GitHub returns other than it counts. */
async function listOwned(owner: string, runner: Runner): Promise<Listed[]> {
  const pages = await graphql<ListPage["data"]>(LIST, { owner }, { paginate: true, runner });
  const connections = pages.map((page) => page.data.repositoryOwner?.repositories);
  if (connections.some((c) => !c)) throw new Error(`GitHub account ${owner} was not found`);
  const nodes = connections.flatMap((c) => c!.nodes);
  const distinct = new Set(nodes.map((n) => n.nameWithOwner.toLowerCase())).size;
  const counts = new Set(connections.map((c) => c!.totalCount));
  if (counts.size !== 1 || distinct !== nodes.length || distinct !== connections[0]!.totalCount) {
    throw new Error(`Listed ${distinct} distinct of ${[...counts].join(" or ")} repositories of ${owner}`);
  }
  return nodes;
}

/**
 * Whether Renovate would find a configuration in this repository. An empty repository has none.
 * Anything GitHub lists but does not return, or a package.json too large for it to return, is an
 * error: it says nothing about whether the repository is configured.
 */
export function hasRenovateConfig(repo: Contents): boolean {
  const unreadable = (what: string) => new Error(`Could not read ${what} in ${repo.nameWithOwner}`);
  if (!repo.root) {
    if (repo.isEmpty) return false;
    throw unreadable("the default branch");
  }
  const listed = (t: Tree, dir: string) => {
    if (t?.entries === null) throw unreadable(dir || "the root");
    return t?.entries ?? [];
  };
  const root = listed(repo.root, "");
  const has = (name: string, type: string) => root.some((e) => e.name === name && e.type === type);
  for (const [dir, t] of [[".github", repo.github], [".gitlab", repo.gitlab]] as const) {
    if (has(dir, "tree") && !Array.isArray(t?.entries)) throw unreadable(dir);
  }
  // A Blob answer always carries both fields; text is null, not absent, for a binary file.
  if (has("package.json", "blob") && (typeof repo.pkg?.isTruncated !== "boolean" || repo.pkg.text === undefined)) {
    throw unreadable("package.json");
  }
  const files = (t: Tree, dir: string) =>
    listed(t, dir).filter((e) => e.type === "blob").map((e) => (dir ? `${dir}/${e.name}` : e.name));
  const present = new Set([...files(repo.root, ""), ...files(repo.github, ".github"), ...files(repo.gitlab, ".gitlab")]);
  if (RENOVATE_CONFIG_FILES.some((file) => present.has(file))) return true;
  if (repo.pkg?.isTruncated) throw new Error(`package.json in ${repo.nameWithOwner} is too large to read`);
  if (typeof repo.pkg?.text !== "string") return false;
  try {
    return Boolean((JSON.parse(repo.pkg.text) as { renovate?: unknown } | null)?.renovate);
  } catch {
    // Renovate skips a package.json it cannot parse, so it configures nothing.
    return false;
  }
}

/**
 * The repositories to watch: every repository the owners own that is neither archived, a fork, an
 * advisory fork nor excluded, and has a Renovate configuration.
 *
 * Any failed or incomplete lookup rejects. A shorter list would look like a smaller estate and
 * nobody would notice the repositories that fell out of coverage.
 */
export async function discoverRepos(
  settings: Pick<Settings, "owners" | "exclude">,
  runner: Runner = defaultRunner,
): Promise<Discovery> {
  // GitHub logins ignore case, so "o" and "O" would list, and report, every repository twice.
  const owners = settings.owners.length
    ? settings.owners.filter((owner, i, all) => all.findIndex((o) => o.toLowerCase() === owner.toLowerCase()) === i)
    : [(await gh<{ login: string }>("user", { runner })).login];
  const excludedNames = new Set(settings.exclude.map((repo) => repo.toLowerCase()));
  const candidates: string[] = [];
  const excluded: string[] = [];
  for (const owner of owners) {
    for (const repo of await listOwned(owner, runner)) {
      if (repo.isArchived || repo.isFork || isAdvisoryFork(repo)) continue;
      if (excludedNames.has(repo.nameWithOwner.toLowerCase())) excluded.push(repo.nameWithOwner);
      else candidates.push(repo.nameWithOwner);
    }
  }
  const configured: string[] = [];
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE);
    const [page] = await graphql<Record<string, Contents | null>>(contentsQuery(batch), {}, { runner });
    for (const [j, name] of batch.entries()) {
      const repo = page!.data[`r${j}`];
      if (!repo) throw new Error(`Could not read ${name}`);
      if (hasRenovateConfig(repo)) configured.push(repo.nameWithOwner);
    }
  }
  return { owners, repos: configured, excluded };
}
