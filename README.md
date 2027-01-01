# dependency-watchdog

Scheduled jobs that tell you when your Renovate automation has stopped working, and keep its
release-age exclusion lists from silently becoming permanent. Optional Codex recovery investigates
incidents and prepares tested repairs.

- **watchdog** reports persistent findings and sends weekly reminders. Inspect its run report to check coverage.
- **prune** proposes a PR removing pnpm `minimumReleaseAgeExclude` or uv `exclude-newer-package` entries that have aged past the cooldown.
- **notification sweep** (opt-in) marks Renovate pull request threads done in your GitHub notification inbox every minute. See [Notification sweep](#notification-sweep).
- **recovery** calls an installed Codex CLI to investigate confirmed incidents. See [Codex recovery](docs/recovery.md).
- **Tumbleweed mirror** is a GitHub Actions workflow, not a local job. It copies each openSUSE Tumbleweed snapshot to `ghcr.io/martinfrancois/tumbleweed` before registry.opensuse.org deletes it, so a snapshot pinned under the 7-day cooldown still exists when it is used. See [Tumbleweed mirror](docs/tumbleweed-mirror.md).

No dependencies. Node's standard library, `git` and the GitHub CLI, plus `pnpm`, or `uv` and
bubblewrap, for the prune to validate the file it edits. A watchdog that
can be broken by a dependency update would be an unusually stupid way for this to fail.

## Who this is for

You have several repositories on Renovate with `lockFileMaintenance` and a release-age cooldown
(`minimumReleaseAge` in pnpm, `exclude-newer` in uv, or Renovate's own), you automerge routine updates, and you do not read
every pull request. The failure mode you are worried about is not a bad update, it is the automation
quietly stopping and nobody noticing for a month.

If you read every dependency pull request as it arrives, you do not need this.

## Why not a GitHub Action

A monitor hosted on the thing it monitors shares its failure modes. Actions billing lapsed on the
repositories this was built for, every workflow stopped, and an Actions-hosted watchdog would have
gone quiet at exactly the moment it was needed. Quiet is indistinguishable from healthy.

Running it elsewhere moves the single point of failure to that machine, which is why
[healthchecks.io](https://healthchecks.io) is not optional here. It is the only component that is
neither on your server nor on GitHub, so it is the only one that can report that both have stopped.

## Install

```bash
git clone https://github.com/martinfrancois/dependency-watchdog.git
cd dependency-watchdog
```

The checkout can live anywhere; `install.sh` substitutes its own path into the systemd units.

### 1. Prerequisites

```bash
node --version    # 26 or newer
gh auth status    # scopes: repo, workflow
```

Node 26, the version CI tests, is required. The sources are TypeScript and are run directly by
node's type stripping, with no build step and no compiler at runtime. There is nothing to transpile
and nothing in `node_modules` that runs in production.

The official Linux binaries of the required Node link against `libatomic.so.1`. Without it, `node` exits at
start with "error while loading shared libraries: libatomic.so.1", so install the `libatomic1`
package (Debian, Ubuntu, openSUSE) or `libatomic` (Fedora) first.

The jobs authenticate through `gh` rather than a token you paste somewhere, so there is no
long-lived secret in this repository and nothing to rotate. If that auth lapses, every API call
throws, the run aborts before pinging healthchecks.io, and the dead man's switch fires. That is
intended: a blind watchdog must not look healthy.

### 2. Settings

```bash
export DEP_WATCHDOG_CONFIG_DIR=~/.config/dep-watchdog
mkdir -p ~/.config/dep-watchdog
cp config.example.json ~/.config/dep-watchdog/config.json
$EDITOR ~/.config/dep-watchdog/config.json
```

The jobs read the directory from that variable only and refuse to start without it. `install.sh`
writes it into the units, defaulting to the path above.

Nothing is required. The jobs find the repositories to watch on every run: each repository owned
by an account in `owners` (the account `gh` is logged in as when that list is empty) that is neither
archived nor a fork, a security advisory's temporary private fork included, and holds a Renovate
configuration where Renovate looks for one: `renovate.json`, `renovate.jsonc` or `renovate.json5`
at the root or under `.github/` or `.gitlab/`, `.renovaterc`, `.renovaterc.json`,
`.renovaterc.jsonc`, `.renovaterc.json5`, or a `renovate` key in `package.json`. List repositories
to leave out under `exclude` as `owner/name`.

A failed or incomplete lookup fails the run instead of watching fewer repositories, so coverage
never shrinks without a failed heartbeat. A repository still leaves coverage when it is archived,
transferred to another account or loses its Renovate configuration. `node src/cli-watchdog.ts
--dry-run` prints the repositories it would watch, and each run report records them under
`discovery`. Discovery takes a few GraphQL requests per run, not one per repository.

For monorepos, point `workspaceFiles` at wherever the pnpm settings actually live. For a uv
repository, point it at `pyproject.toml`; a path ending in that name switches the repository to the uv
format described below. The prune runs `uvCommand` (default `uv`) for those, and the unit's `PATH`
holds only node's directory, `~/.local/bin`, and the system directories, so give the absolute path
to a uv installed by a version manager. Set `commitName`
and `commitEmail` before enabling the prune; it refuses to push without them rather than attributing
automated commits to whatever identity happens to be on the machine.

### 3. Telegram

1. Message [@BotFather](https://t.me/BotFather), send `/newbot`, follow the prompts, copy the token.
2. **Send your new bot a message.** Telegram will not reveal a chat to a bot nobody has spoken to,
   so the installer cannot resolve the chat id until you do.

### 4. healthchecks.io

1. Create a check. **Period 1 day, grace 6 hours**, which tolerates the randomised timer delay and a
   single missed run without crying wolf.
2. Set its integration to **Telegram, not email**. The one alert that means "your monitoring is
   dead" must not arrive in a mailbox you do not read.
3. Copy the ping URL.

### 5. Secrets

```bash
cp config.env.example ~/.config/dep-watchdog/config.env
chmod 600 ~/.config/dep-watchdog/config.env
$EDITOR ~/.config/dep-watchdog/config.env
```

Leave `TELEGRAM_CHAT_ID=AUTO`. Environment variables of the same names take precedence, if you would
rather inject them.

### 6. Run it

```bash
./install.sh                          # watchdog, recovery and prune timers
ENABLE_PRUNE=0 ./install.sh           # watchdog and recovery, prune timer left as it is
ENABLE_NOTIFICATIONS=1 ./install.sh   # all three plus the notification sweep
```

It refuses while anything is still `PLACEHOLDER`, resolves the chat id, dry runs, installs the
units, enables linger so the timers survive logout and reboot, and starts them.

The installer pins the directory of the running Node executable, even when a version manager
starts it through a shim. Run `./install.sh` again after upgrading Node, before removing the old
version. The prune service looks for pnpm beside Node, then in `~/.local/bin` and system directories.
The installer warns if `pnpm --version` fails on that search path outside the checkout.

### 7. Verify the part everyone skips

```bash
systemctl --user stop dep-watchdog.timer
# wait past the healthchecks.io period plus grace; confirm it alerts you
systemctl --user start dep-watchdog.timer
```

An untested dead man's switch is decoration.

## What it reports

Five checks run against each configured repository.

| Condition | Default threshold |
| --- | --- |
| A Renovate security PR remains open | 48 hours since opening |
| A Renovate PR currently has failing checks | 7 days since opening |
| A lockfile maintenance PR remains open | 15 days since opening |
| Matured exclusions remain after the weekly prune had time to run | 7 days since first observation |
| The failing default-branch history includes a dependency commit | Two consecutive observations |

PR age is not continuous failure duration. A 15-day-old PR that first failed yesterday is still
15 days old. Alerts state the PR age and include the current head SHA and failing checks.

A finding must appear on two consecutive observations before notification. The watchdog sends a
new Telegram message every `escalateAfterDays` while it remains open, seven days by default. These
are separate messages, not replies in a Telegram thread. Ordinary scans send no all-clear messages.
When recovery is enabled, investigation and review messages are yellow; blocked repairs are red.

Security findings take precedence over ordinary failing-PR findings. An old maintenance PR with
failing checks uses the failing-PR alert once its threshold is reached. This avoids two alerts for
the same blocker.

The default-branch check reads the repository's actual default branch, including repositories with
strict merge rules. A dependency commit in failing history does not prove that it caused the
failure. Post-merge jobs, policy checks, and audit failures also appear here. A passing current head
ends the finding. A head without check results has unknown health, recorded in the report.

A reported failing PR or default branch stays open until its checks pass, the PR closes, or a later
default-branch commit passes. Checks that are still running or cancelled, or that a billing block
kept from starting, are undecided: they clear nothing and send nothing, reminders included. Once a
scan is definite again and still finds the failure, a reminder that fell due in the meantime is sent.
A branch finding also ends once its commit is no longer among the latest 20.

## What the watched repositories need

### The security check needs a label

```json
{
  "vulnerabilityAlerts": {
    "labels": ["security"]
  }
}
```

Renovate does not label vulnerability-driven pull requests unless you ask it to. Without this,
security pull requests are indistinguishable from ordinary ones and the check never fires. Use a
different label if you prefer, and set `securityLabels` in `config.json` to match.

Matching on the title instead is not an option: doing so matched nineteen unrelated pull requests
during development, which is why both the label and Renovate authorship are required.

### Lockfile maintenance

```json
{
  "lockFileMaintenance": {
    "enabled": true,
    "schedule": ["* 0-3 * * 1"]
  }
}
```

The watchdog reports overdue open maintenance PRs. It does not infer a stopped job from absent
commits. A refresh has no commit to make when resolution produces no changes, and ordinary updates
also change lockfiles. Searching a fixed number of commit titles cannot establish scheduler health.
The report records the open PRs and whether a lockfile exists.

The setting names `checks.lockfileRefresh` and `thresholds.noRefreshDays` remain compatible with
existing configurations. The latter now limits the age of an open maintenance PR.

This leaves a coverage limit: detecting a Renovate job that stops before producing any PR needs a
separate heartbeat or Renovate execution logs. The GitHub evidence collected here does not prove
that every scheduled refresh ran. See [Renovate's maintenance configuration](https://docs.renovatebot.com/configuration-options/#lockfilemaintenance).

### The exclusion check needs the pnpm cooldown

```yaml
# pnpm-workspace.yaml
minimumReleaseAge: 10080          # 7 days, in minutes
minimumReleaseAgeExclude:
  - "@next/env@16.3.0"
```

Only relevant if you run the package-manager-level cooldown as well as Renovate's. The two are not
redundant: Renovate's `minimumReleaseAge` governs what it proposes, while pnpm's governs what any
install may resolve, including one a person runs by hand. The second is what makes a typo'd manual
`pnpm add` safe.

The exclude list is the escape hatch for the case that motivates it: a critical fix published an
hour ago, which the cooldown would otherwise block for a week. Adding the exact version there lets
that one install through and leaves the gate closed for everything else. Those entries are meant to
be temporary, and forgetting to remove them is exactly what this project watches for. The cooldown
is read from `minimumReleaseAge` in `pnpm-workspace.yaml` when set, and falls back to
`thresholds.cooldownDays` otherwise.

The matching Renovate side, so the two agree rather than fighting:

```json
{
  "minimumReleaseAge": "7 days",
  "minimumReleaseAgeBehaviour": "timestamp-required",
  "internalChecksFilter": "strict"
}
```

`timestamp-required` refuses to age a release whose publish time cannot be established, rather than
assuming the best. `strict` stops Renovate raising a pull request that pnpm would then refuse to
install, which otherwise produces a queue of pull requests that cannot go green.

### The exclusion check for uv

```toml
# pyproject.toml
[tool.uv]
exclude-newer = "7 days"

[tool.uv.exclude-newer-package]
# ruff 0.17.0: security fix. Prune after 2026-10-16T19:47:30Z.
ruff = "2026-10-09T19:47:30Z"
```

uv has no exact-version exemption. An entry is a per-package cutoff instead, set just past the last
upload of the fixed version, so it admits that version and nothing newer. The date is all the check
needs: an entry has matured once it is one cooldown old, because the global cutoff then admits every
file the entry admitted. No registry lookup is involved. The cooldown is read from `exclude-newer`
in the same file when it is a relative span, and falls back to `thresholds.cooldownDays` otherwise.

Pruning matters more here than for pnpm. A per-package cutoff overrides the global one, so a
forgotten entry holds its package at the fixed version: a pinned dependency fails its next Renovate
update, and a transitive one silently stops receiving updates.

Only the `[tool.uv.exclude-newer-package]` table form is read. An inline table or dotted key with
the same meaning is reported as an error rather than read as "no entries". Values that are not
timestamps, such as `false`, are never reported or pruned: they are deliberate settings, not
security exemptions.

### The failing-pull-request check needs nothing

It reads check runs and commit statuses, which exist regardless of configuration.

## What the prune does

Proposes a PR removing `minimumReleaseAgeExclude` entries whose version is older than the cooldown,
or `exclude-newer-package` entries whose cutoff is. It validates the edited file, checks that no
other files changed, and reuses an open prune PR for the same entries. It respects Git hooks and
leaves merging to the operator.

The prune edits nothing but its own files. Comments, tests or ADRs elsewhere that still name a
removed entry, or the `minimumReleaseAgeExclude` key once its last entry is gone, are listed in the
PR body under "References to check" with their path and line, in a code block, capped at
`REFERENCE_LIMIT` lines of `REFERENCE_WIDTH` characters in `src/prune.ts`. Lockfiles are not
searched, because a matured version stays locked. A failed search is noted in the PR body and
does not stop the prune.

uv records the table in `uv.lock`, so a uv prune changes both files. It re-locks a copy of the
edited `pyproject.toml` and the current `uv.lock` with `uv lock` and `uv lock --check`, and refuses
to push unless every locked package version is unchanged and the new lock differs from the old one
by exactly the removed entries.

The prune holds GitHub credentials, and uv can run code it was handed even with `--no-build`: it
executes the project environment's interpreter to read its version, follows `.python-version` to an
executable, and builds the root project to read dynamic metadata. Three layers keep that from
happening:

- uv only ever sees a copy of `pyproject.toml` and `uv.lock`, so no `.venv`, `.python-version` or
  build backend from the repository is there to run, and it gets a system interpreter under `/usr`
  (`uv python find --system` on a system `PATH`); one anywhere else is refused.
- Before uv runs, Python's `tomllib` reads the copy offline and refuses anything uv would have to
  build: dynamic metadata, no static version, `[tool.uv.sources]`, a uv workspace, or a direct
  reference such as `pkg @ file:...`. Those projects have to be pruned by hand.
- Both run inside bubblewrap (`bwrap`), which shows only `/usr`, the loader paths,
  `/etc/resolv.conf` and `/etc/hosts`, the copy, a throwaway cache and uv: no home directory, no
  configuration directory, no runtime sockets, and a cleared environment. Only the uv steps share
  the network, because uv needs the package index. Without `bwrap` the uv prune refuses to run.

The pnpm side passes `--ignore-scripts` for the same reason.

It is a job rather than a CI check on purpose. A check that fails when an entry turns eight days old
is triggered by the passage of time, not by a change. It would go red on an unrelated commit and,
being required, block whatever is behind it, including your next security pull request. A guard whose
failure mode is "delay security fixes" is worse than the drift it prevents.

### Why it has four guards

An early version of this script emptied `main` in two repositories. Its block scanner stopped at the
first comment line, concluded the exclusion list was empty, deleted the key and orphaned every entry;
the unparseable result went straight to `main`. The attempted revert then ran in a shallow clone,
where `git revert` has no parent to diff against, and deleted the entire tree.

Nothing between "edit the text" and "git push" had looked at the result. All four guards close that
gap:

1. **Outcome invariant.** The edited file is re-parsed and the entries that should remain must
   remain. This is the check that catches the original bug, and structural damage generally rather
   than one anticipated shape of it.
2. **The package manager must accept the file.** `pnpm install --lockfile-only` runs against a pnpm
   edit; if pnpm rejects it, the original is restored and nothing is pushed. A uv edit must pass
   `uv lock` and `uv lock --check`, run in a sandbox.
3. **Resolution must not change.** For pnpm, only the workspace file may change: a touched lockfile
   would mean the edit altered resolution, which removing a matured entry must never do. For uv,
   only `pyproject.toml` and `uv.lock` may change, every locked version must stay the same, and the
   lock may lose nothing but the removed entries.
4. **`main()` runs only as the process entry**, so importing a module for a test cannot perform a
   live push. That is how the incident reached production.

If you ever need to undo a bad push: restore with `git checkout <last-good-sha> -- .` and commit.
That is additive and needs no force push. Never `git revert` in a shallow clone.

## Operating

```bash
systemctl --user list-timers 'dep-*'
journalctl --user -u dep-watchdog.service -n 100 -o cat
journalctl --user -u dep-prune.service -n 100 -o cat
node src/cli-watchdog.ts --dry-run
node src/cli-watchdog.ts --json > /var/tmp/watchdog-report.json
node src/cli-prune.ts --dry-run
```

Set `DEP_WATCHDOG_CONFIG_DIR` in the shell first, as in step 2.

Both watchdog inspection modes are read-only, including on failure. They send no Telegram messages
or healthchecks pings and write no state. Text output includes every finding, including suppressed
ones. JSON includes all configured checks, their evidence, durations, failures, disabled checks,
notification decisions, next reminder dates, run ID, source digest, and effective settings.

`complete: true` means the enabled checks completed without an observation error. It does not mean
all repositories passed CI. Check the findings and each check's evidence and assessment.

Normal scheduled runs save these files under `$XDG_STATE_HOME/dep-watchdog`, defaulting to
`~/.local/state/dep-watchdog`:

- `state.json` tracks confirmation and notification times. Writes use an atomic rename. Corrupt
  state produces a `state_reset` journal event before starting fresh.
- `last-run.json` contains the latest watchdog inspection and delivery acknowledgements.
- `last-prune.json` contains the most recent prune results per repository, including errors.

The journal also receives JSON `discovery`, `check`, `finding`, and `run` events. Search by the finding ID in an
alert to recover the evidence and reason for sending it. Journal retention follows the server's
journald configuration. The latest report files replace their previous versions.

Each Telegram message the watchdog or recovery worker tries to send adds a JSON `telegram` event to
the journal of the service that sent it, with the message heading, the HTTP status (or `no response`)
and, when available, Telegram's message id.

API errors remain errors. A failed lookup preserves confirmed incidents and discards unconfirmed
sightings so a later observation must be confirmed again. It does not report those incidents as
resolved. Delivery saves state after each successful message, so a later send failure leaves only
unsent messages due for retry. A process crash after Telegram accepts a message but before the state
write still permits a duplicate; Telegram sendMessage does not provide an idempotency key here.

Only the daily watchdog acknowledges its healthchecks.io heartbeat. The weekly prune must not
clear a failed watchdog heartbeat. Inspect the prune timer and `last-prune.json` when exclusion
findings persist. `thresholds.exclusionGraceDays` defaults to seven days for the weekly timer; change
it when changing the prune schedule.

## Notification sweep

GitHub notifies everyone watching a repository about every pull request Renovate opens, rebases
or merges, and Renovate's `reviewers` setting adds a review request on top. Watch settings filter by
event type (issues, pull requests, releases), never by author, so you cannot mute Renovate there
without also muting pull requests from people.

The sweep runs every minute. It only touches repositories owned by the accounts in
`owners` in `config.json`, or by the account `gh` is logged in as when that list is
empty. Every thread in any other repository stays, Renovate's included, unless you turn on
`notificationClearElsewhere` below. In the owners' repositories it marks these threads done:

- pull requests opened by `renovate[bot]`
- release-please pull requests, which every merge updates
- prune pull requests, open or closed. The prune opens them with your `gh` token, so they are
  recognised by their `watchdog/prune-` branch and by being yours. Unlike your other closed pull
  requests, a person's comment after the close does not keep one; a mention does.
- releases a bot published for the merge of a Renovate or release-please pull request, or of one
  you opened
- closed pull requests you opened, unless another person commented on or reviewed one after it
  closed. Agents working as you open most of these, and their merges and the review bots that
  comment afterwards would otherwise fill the inbox. Your own pull requests look the same to
  GitHub, so they are cleared too once closed. Open ones stay.

A release a person published stays.

Some repositories need nothing from your inbox at all, for example ones where agents do all the
work as your account, so their mentions and review requests are the agents' own. List them under
`notificationClearAllRepos` in `config.json` as `owner/name`, for example
`["your-org/your-repo"]`, and the sweep marks every thread in them done, whatever its type or
reason, without looking up the pull request, release or comments behind it. The sweep ignores a
listed repository outside the `owners`, or outside your own account when that list is
empty. A repository that does not exist yet can be listed in advance.
GitHub reports a renamed repository's threads under its new name, so the list needs the current
name. To stop clearing a repository, remove it from the list; the threads already cleared stay
done and new ones arrive as usual.

If your own automation answers claims on issues and reviews contributors' pull requests, set
`notificationClearContributions` to `true` in `config.json`. It is off by default, because without
such automation it hides pull requests nobody looks at. In the owners' public repositories the sweep
then also clears the following, and keeps only threads where a person waits for your answer:

| Thread | Stays while |
| --- | --- |
| An issue you opened, or a closed issue anybody opened | another person's comment has no answer |
| An open pull request from a contributor | its description, a comment or a review mentions you and has no answer |
| A closed pull request from a contributor | a comment or review written after the close has no answer |
| A bot's release of a contributor's pull request | never |

A comment has an answer once you comment on the thread after it, or give it a thumbs up. `/take` and
`/untake` count as answered once the
[claim workflow](https://github.com/martinfrancois/.github/blob/main/.github/workflows/claim-issue.yml)
replies, and so does a request in plain words that it replies to. A claim stays if the workflow's
reply names you, which it does when you have to decide, or if the comment also asks something else.
Open issues other people report always stay, as does everything in private repositories.

The sweep cannot tell whether your automation still runs. If it stops, new pull requests from
contributors no longer show up in your inbox, so monitor it separately.

For pull requests you opened in other people's public repositories, set `notificationClearElsewhere`
to `true`. It is off by default. The sweep then clears them, except while one of these is true:

- A person's comment, or a bot's comment that mentions you, has no answer.
- The latest verdict of a reviewer, a review bot included, requests changes to the latest commit and
  you haven't commented since.
- Someone else closed it without merging.

An approval stays only if it contains a question mark. A merge settles the comments written before
it, and coverage reports count as a bot's. Being assigned to your own pull request changes nothing,
because many projects assign every author. Everything else in those repositories stays, so you still
see when somebody credits your work in their own pull request or in a release.

With either setting on, the sweep looks at a waiting thread again every 15 minutes, because your
answer often leaves the thread's timestamp as it was. Turning one on decides every thread in the
inbox again.

The sweep looks at read threads too, because opening a pull request or its email marks the thread
read but leaves it in the inbox. Outside `notificationClearAllRepos`, and apart from
the threads the two settings above clear, a thread where someone mentions you stays, and keeps
staying for 90 days even after a later rebase changes the reason GitHub reports for it. Bots write your handle into
changelogs and release notes, which GitHub also reports as a mention, and review bots do the same on
your pull requests, so on a release-please pull request, a prune pull request or one of your closed
pull requests only another person's mention in a comment or review counts, and on a bot's release
none does. Done threads come back if something new happens on them, and the next run clears them
again.

Each run first asks GitHub whether the inbox changed, using `If-None-Match` with the previous
response's `ETag`. GitHub answers `304 Not Modified` when it did not, and a 304 does not count
against the API rate limit. `If-Modified-Since` stopped working for this in December 2026: GitHub
answered it with a `200` every time, so every poll listed the inbox. A changed inbox costs a listing
of every thread in it, one request per 50 threads, plus a few lookups for each thread not decided
before, for up to five threads at a time. The sweep also honours `X-Poll-Interval`, which was 60
seconds when this was written.

Your own actions do not change the ETag when the thread is not on the first page: GitHub orders the
listing by when it last sent you a notification on a thread, and your own actions send you nothing.
So the sweep also lists the whole inbox at the first poll 15 minutes or more after its last listing,
whatever the ETag says. A pull request you merge long after its last comment from someone else is
cleared at that listing.

The listing does not use the API's `since` parameter. GitHub filters it by when you were last sent
a notification on a thread, not by the `updated_at` it reports, and your own actions send you
nothing. Once `since` has moved past the last notification on a pull request you then merge, the
merge never shows up in such a listing, and the pull request stayed in the inbox.

A lookup that fails, for example in a repository the `gh` token cannot read, is logged and the run
carries on with the other threads, then exits non-zero so `systemctl --user status` shows it.

It cleans the web inbox only. Emails and mobile pushes go out when the notification is created,
before any sweep can see it, so filter those in your mail client, or remove `reviewers` from the
Renovate config to stop review requests at the source.

```bash
node src/cli-notifications.ts --dry-run   # lists what it would clear, marks nothing, writes no state
journalctl --user -u dep-notifications.service -n 50 -o cat
```

`~/.local/state/dep-watchdog/notifications.json` keeps the last `ETag`, when the inbox was last
listed, the next allowed poll time, the threads already looked up, those waiting for your answer and
those that carried a mention. Deleting it makes
the next run decide every thread again, and forgets which threads were protected by a mention.

Apart from waiting threads, a run never looks again at a thread it already decided on until something
new happens there. A new rule in the code therefore leaves the threads already in the inbox alone. To apply it to them, remove
`etag`, `nextPollAt` and `decided` from that file and keep `mentioned`; the next run then
decides every thread again. Adding a repository to `notificationClearAllRepos` does this by
itself: the file remembers the list, and the first poll after the list gains a repository decides
every thread again. A thread whose lookup failed is looked up again at the next listing, and in a
repository listed there the next poll lists again even if the inbox did not change.

## Limitations

- **pnpm and uv only.** The exclusion logic reads `minimumReleaseAgeExclude` from
  `pnpm-workspace.yaml` and `[tool.uv.exclude-newer-package]` from `pyproject.toml`, one file per
  repository. npm's `min-release-age` and bun's `minimumReleaseAge` have no equivalent list, so the
  prune has nothing to do there. The other four checks work regardless of package manager.
- **Telegram only.** The notifier is one small module; adding another channel means implementing one
  function.
- **GitHub only**, through `gh`.
- **systemd user units.** On other init systems the scripts run fine from any scheduler; only
  `install.sh` is systemd-specific.

## Licence

MIT.
