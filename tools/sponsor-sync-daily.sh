#!/usr/bin/env bash
# Daily catch-up of the sponsor wallet, so a session's last step (sponsor-submit) only has a day of events to read.
# Run by the systemd user timer in tools/systemd/ (README of that folder); by hand it does the same.
# It reads SPONSOR_MNEMONIC and BLOCKFROST_PROJECT_ID from the repo's .env at run time (only those two lines, never
# sourced, never printed); sponsor-sync deletes them from its environment after reading, as always.
# It does nothing while anything else may use the sponsor's saved state: two writers would clobber it.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"

busy="$(pgrep -af 'dist/sponsor-(sync|submit)\.js|tools/optical_hot\.py|hot_server\.py' || true)"
if [[ -n "$busy" ]]; then
  echo "Skipped: the sponsor's state is in use (a sponsor script, optical_hot.py or the hot page server is running)."
  exit 0
fi

# Node 22 from nvm, as .nvmrc asks (systemd does not load the shell profile).
node="${SPONSOR_SYNC_NODE:-}"
if [[ -z "$node" ]]; then
  node="$(ls -d "$HOME"/.nvm/versions/node/v22.*/bin/node 2>/dev/null | sort -V | tail -1 || true)"
fi
[[ -x "$node" ]] || { echo "No Node 22 found: set SPONSOR_SYNC_NODE to its path."; exit 1; }

env_value() {  # the value of one KEY=value line, outer quotes removed; empty if absent
  local line
  line="$(grep -m1 "^$1=" .env 2>/dev/null || true)"
  line="${line#*=}"
  line="${line%\"}"; line="${line#\"}"; line="${line%\'}"; line="${line#\'}"
  printf '%s' "$line"
}
[[ -f .env ]] || { echo "No .env in $repo."; exit 1; }
SPONSOR_MNEMONIC="$(env_value SPONSOR_MNEMONIC)"
BLOCKFROST_PROJECT_ID="$(env_value BLOCKFROST_PROJECT_ID)"
[[ -n "$SPONSOR_MNEMONIC" && -n "$BLOCKFROST_PROJECT_ID" ]] || { echo "SPONSOR_MNEMONIC or BLOCKFROST_PROJECT_ID missing from .env."; exit 1; }
export SPONSOR_MNEMONIC BLOCKFROST_PROJECT_ID
export MIDNIGHT_NETWORK="${MIDNIGHT_NETWORK:-preprod}"
unset PROOF_SERVER_URL  # sponsor-sync proves nothing

echo "Daily sponsor sync, network $MIDNIGHT_NETWORK, $("$node" --version)."
exec "$node" dist/sponsor-sync.js
