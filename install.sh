#!/usr/bin/env bash
#
# Install the watchdog, recovery and prune timers for the current user.
#
# Safe to re-run: it reinstalls the units and restarts the timers. It refuses to enable anything
# while credentials are missing, because a watchdog that cannot reach you is worse than none at
# all: its silence reads as good news.
#
# Environment:
#   ENABLE_PRUNE=0          leave the prune timer as it is, disabled on a first install
#   ENABLE_NOTIFICATIONS=1  also clear Renovate threads from your GitHub notification inbox
#   DEP_WATCHDOG_CONFIG_DIR override the config directory (default $XDG_CONFIG_HOME/dep-watchdog)
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${DEP_WATCHDOG_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/dep-watchdog}"
SECRETS="$CONFIG_DIR/config.env"
SETTINGS="$CONFIG_DIR/config.json"
export DEP_WATCHDOG_CONFIG_DIR="$CONFIG_DIR"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

say() { printf '  %s\n' "$*"; }
die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }

echo "Installing from $REPO_DIR"

command -v node >/dev/null || die "node is not on PATH. Node 26+ is required."
node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
[ "$node_major" -ge 26 ] || die "Node 26+ is required; found $(node --version)."
command -v gh   >/dev/null || die "the GitHub CLI (gh) is not on PATH."
gh auth status >/dev/null 2>&1 || die "gh is not authenticated. Run: gh auth login"
say "node $(node --version), gh authenticated"

# A version manager's shim can select a different Node in a temporary clone.
NODE_BIN="$(dirname "$(node -p 'process.execPath')")"
say "toolchain at $NODE_BIN"
# Check the prune unit's PATH outside the checkout, where the job runs pnpm.
if ! (cd / && PATH="$NODE_BIN:$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin" pnpm --version >/dev/null 2>&1); then
  say "warning: the prune service cannot run pnpm. Install it beside node or in ~/.local/bin"
  say "         to validate pnpm workspace files."
fi

# The uv prune runs uv inside bubblewrap so code it is handed cannot reach these credentials, and
# refuses to run without it.
if ! command -v bwrap >/dev/null 2>&1; then
  say "warning: bubblewrap (bwrap) is not installed. The prune will refuse to prune uv projects."
fi

[ -f "$SETTINGS" ] || die "No $SETTINGS. Copy config.example.json there."
[ -f "$SECRETS" ]  || die "No $SECRETS. Copy config.env.example there and fill it in."
# Only actual assignments count. The example file explains the word PLACEHOLDER in a comment, and
# matching that comment would refuse a correctly filled file.
if grep -qE '^[A-Za-z_][A-Za-z0-9_]*=.*PLACEHOLDER' "$SECRETS"; then
  grep -nE '^[A-Za-z_][A-Za-z0-9_]*=.*PLACEHOLDER' "$SECRETS" >&2
  die "Credentials above are still PLACEHOLDER. Fill them in, then re-run."
fi
say "config present"

# Resolve the Telegram chat id if it is still AUTO. Trailing whitespace and CRLF
# count as AUTO too, so detection and replacement use the same pattern.
if grep -qE '^TELEGRAM_CHAT_ID=AUTO[[:space:]]*$' "$SECRETS"; then
  say "resolving Telegram chat id ..."
  chat="$(node -e '
    import("node:url").then(async ({ pathToFileURL }) => {
      const root = process.argv[1];
      const { loadSecrets } = await import(pathToFileURL(root + "/src/config.ts").href);
      const { resolveChatId } = await import(pathToFileURL(root + "/src/notify.ts").href);
      const token = loadSecrets({ required: false }).TELEGRAM_BOT_TOKEN;
      if (!token || token === "PLACEHOLDER") {
        throw new Error("TELEGRAM_BOT_TOKEN is unset. Put it in config.env or the environment.");
      }
      process.stdout.write(await resolveChatId(token));
    }).catch((e) => { console.error(e.message); process.exit(1); })
  ' "$REPO_DIR")" || die "Could not resolve the chat id. Send your bot a message first."
  sed -i.bak -E "s|^TELEGRAM_CHAT_ID=AUTO[[:space:]]*$|TELEGRAM_CHAT_ID=$chat|" "$SECRETS" && rm -f "$SECRETS.bak"
  grep -qE "^TELEGRAM_CHAT_ID=${chat}[[:space:]]*$" "$SECRETS" ||
    die "Could not write the resolved chat id to $SECRETS."
  say "chat id resolved: $chat"
fi

# Dry run before scheduling anything. If the watchdog cannot read GitHub or the settings are
# malformed, stop here rather than installing a timer that fails silently every morning.
say "dry run ..."
node "$REPO_DIR/src/cli-watchdog.ts" --dry-run >/dev/null || die "Dry run failed. Not installing."
say "dry run ok"

# Units, with the repository and config paths substituted so both can live anywhere.
mkdir -p "$UNIT_DIR"
for unit in "$REPO_DIR"/systemd/*.service "$REPO_DIR"/systemd/*.timer; do
  sed -e "s|__REPO_DIR__|$REPO_DIR|g" -e "s|__NODE_BIN__|$NODE_BIN|g" -e "s|__CONFIG_DIR__|$CONFIG_DIR|g" "$unit" > "$UNIT_DIR/$(basename "$unit")"
  chmod 0644 "$UNIT_DIR/$(basename "$unit")"
done
systemctl --user daemon-reload
say "units installed to $UNIT_DIR"

# Linger, so the timers run when nobody is logged in and survive a reboot. Without it the whole
# thing only runs while a session happens to be open, which is a silent way to stop working.
if [ "$(loginctl show-user "$USER" --property=Linger --value 2>/dev/null || echo no)" != "yes" ]; then
  loginctl enable-linger "$USER" 2>/dev/null ||
    say "WARNING: could not enable linger; timers will only run while you are logged in"
fi

systemctl --user enable --now dep-watchdog.timer
systemctl --user enable --now dep-recovery.timer
if [ "${ENABLE_PRUNE:-1}" = "1" ]; then
  systemctl --user enable --now dep-prune.timer
  say "watchdog, recovery, and prune timers enabled"
else
  say "watchdog and recovery timers enabled; prune timer left as it was (ENABLE_PRUNE=0)"
fi
# Off unless asked for: it marks the operator's own notifications done, which an install script
# must not start doing by surprise. The unit can only write its state directory, which it names
# as %h/.local/state/dep-watchdog, so create exactly that one.
if [ "${ENABLE_NOTIFICATIONS:-0}" = "1" ]; then
  mkdir -p "$HOME/.local/state/dep-watchdog"
  systemctl --user enable --now dep-notifications.timer
  say "notification sweep enabled"
fi

echo
systemctl --user list-timers 'dep-*' --no-pager || true
echo
say "Now verify the dead man's switch, because an untested one is decoration:"
say "  systemctl --user stop dep-watchdog.timer"
say "  # wait past the healthchecks.io period plus grace, confirm it alerts you"
say "  systemctl --user start dep-watchdog.timer"
