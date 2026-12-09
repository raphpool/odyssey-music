#!/usr/bin/env bash
set -euo pipefail
# Deploy odyssey-server to the dropcliffs droplet.
#
# Writes a .deployed-sha JSON marker into /opt/odyssey-music/ so /api/odyssey/version
# can report what commit is live.
#
# Usage:
#   bash deploy/deploy-server.sh
#   bash deploy/deploy-server.sh --allow-non-main  # deploy a branch other than main
#   bash deploy/deploy-server.sh --dirty           # deploy with uncommitted changes (NOT recommended)

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$REPO_ROOT/deploy/target.sh"
load_deploy_target # TRA-868: SERVER and PUBLIC_ORIGIN come from deploy/target.env, the caller's SERVER wins

ALLOW_NON_MAIN=0
ALLOW_DIRTY=0
for arg in "$@"; do
  case "$arg" in
    --allow-non-main)  ALLOW_NON_MAIN=1 ;;
    --dirty)           ALLOW_DIRTY=1 ;;
  esac
done

cd "$REPO_ROOT"
BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
SHA="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
SHA_SHORT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
DIRTY=0
if ! git diff --quiet || ! git diff --cached --quiet; then
  DIRTY=1
fi

if [[ "$BRANCH" != "main" && $ALLOW_NON_MAIN -eq 0 ]]; then
  echo "ERROR: refusing to deploy from branch '$BRANCH' (expected main)." >&2
  echo "       Either merge to main first, or pass --allow-non-main." >&2
  exit 1
fi
if [[ $DIRTY -eq 1 && $ALLOW_DIRTY -eq 0 ]]; then
  echo "ERROR: working tree is dirty. Commit/stash first, or pass --dirty." >&2
  git status --short >&2
  exit 1
fi
if [[ "$BRANCH" != "main" ]]; then
  echo "WARN: deploying from non-main branch '$BRANCH' ($SHA_SHORT)."
fi
if [[ $DIRTY -eq 1 ]]; then
  echo "WARN: deploying with uncommitted changes (sha $SHA_SHORT does not reflect what's on disk)."
fi

# /etc/odyssey-music.env is owned by the droplet (manual bootstrap, see
# deploy/bootstrap-env.sh). This deploy script does NOT rewrite it — that
# way API keys live on one host only and never round-trip through CI.
cat > "$REPO_ROOT/.deployed-sha" <<EOF
{
  "sha": "$SHA",
  "sha_short": "$SHA_SHORT",
  "branch": "$BRANCH",
  "dirty": $DIRTY,
  "deployer": "$(whoami)@$(hostname)",
  "deployed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "kind": "server"
}
EOF

echo "==> Rsyncing source to $SERVER:/opt/odyssey-music  (branch=$BRANCH sha=$SHA_SHORT)"
# IMPORTANT: --exclude='cache' so we don't delete nodes the server has materialized
# via JIT since the last deploy. The repo `cache/` and the server `cache/` evolve
# independently; both write atomically and share the same schema.
# 2026-12-08 (TRA-910): .env is ignored by git but was not excluded here, so a deploy from a checkout holding
# one shipped the API keys to /opt/odyssey-music/.env with the local mode (often 644). The only secrets file is
# /etc/odyssey-music.env (0600, written by deploy/bootstrap-env.sh). `hide`, not --exclude: an --exclude also protects
# the receiver's copy from --delete, so a .env shipped by an earlier deploy would have stayed forever; a hide rule
# only filters the sender, and --delete then removes that leftover (review of PR #784).
# 2026-12-09 (TRA-911): the dirty guard above only sees tracked files, so a deploy from the usual checkout would
# have shipped .claude/worktrees (14 GB of repository copies, ignored by .git/info/exclude) to a 40 GB disk. Agent
# settings and worktrees never belong on the server; `hide` again, so --delete clears any earlier copy.
rsync -az --delete \
  --exclude='.git' \
  --exclude='node_modules' \
  --exclude='.reviews' \
  --exclude='dist' \
  --exclude='cache' \
  --exclude='mobile-state' \
  --filter='hide .env' \
  --filter='hide .env.*' \
  --filter='hide /.claude/' \
  "$REPO_ROOT/" "$SERVER:/opt/odyssey-music/"

# Seed cache only if the server has none (first deploy).
echo "==> Seeding cache (first deploy only)"
ssh "$SERVER" 'test -d /opt/odyssey-music/cache/nodes && echo "cache exists, keeping"' \
  || rsync -az "$REPO_ROOT/cache/" "$SERVER:/opt/odyssey-music/cache/"

# Also pull the server-only nodes back into the repo so they survive the next deploy
# and are visible to the local CLI / dropcliffs lab generator.
echo "==> Pulling server-only JIT nodes back into repo"
rsync -az --ignore-existing "$SERVER:/opt/odyssey-music/cache/" "$REPO_ROOT/cache/" || true

echo "==> Installing on server + unit + nginx (env is NOT touched)"
ssh "$SERVER" bash -s <<'REMOTE'
set -euo pipefail
cd /opt/odyssey-music

# /etc/odyssey-music.env is the source of truth for API keys and must exist
# before any deploy. Bootstrapped once via deploy/bootstrap-env.sh; never
# rewritten from CI or laptop. Fail loud if missing.
if [[ ! -s /etc/odyssey-music.env ]]; then
  echo "ERROR: /etc/odyssey-music.env missing or empty on droplet." >&2
  echo "Run deploy/bootstrap-env.sh once from a trusted host to seed it." >&2
  exit 1
fi

# Native push is optional, but an enabled partial configuration would reserve notifications with
# no possible provider request. Validate presence and key-file readability without printing a
# credential, topic, device token, or private path.
if grep -qx 'MOBILE_APNS_PUSH_ENABLED=true' /etc/odyssey-music.env; then
  for name in APNS_KEY_ID APNS_TEAM_ID APNS_PRIVATE_KEY_PATH APNS_TOPIC_PREVIEW APNS_TOPIC_PRODUCTION; do
    if ! grep -q "^${name}=." /etc/odyssey-music.env; then
      echo "ERROR: native APNs is enabled but ${name} is missing." >&2
      exit 1
    fi
  done
  APNS_KEY_PATH="$(sed -n -E 's/^APNS_PRIVATE_KEY_PATH=//p' /etc/odyssey-music.env | tail -n 1)"
  if [[ "$APNS_KEY_PATH" != /* || ! -r "$APNS_KEY_PATH" ]]; then
    echo "ERROR: native APNs private key is unavailable to the server." >&2
    exit 1
  fi
fi

# The mobile generation and push registries contain paid-work state plus notification
# reservations. They must survive source replacement and remain private to the service account.
install -d -m 0700 -o root -g root /var/lib/track1-mobile

echo "  -> npm install"
rm -rf node_modules
npm install --omit=optional --no-audit --no-fund --silent

cat > /etc/systemd/system/odyssey-server.service <<'UNIT'
[Unit]
Description=odyssey-music JIT scrape API
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/odyssey-music
EnvironmentFile=/etc/odyssey-music.env
Environment=MOBILE_STATE_DIR=/var/lib/track1-mobile
# MOBILE_PUSH_ENABLED is absent/false by default. Production activation and EXPO_ACCESS_TOKEN
# stay in /etc/odyssey-music.env; never embed either value in this generated unit.
# MOBILE_APNS_PUSH_ENABLED is independent. Its APNS_* settings remain only in the server env file.
# TRA-509 (2026-10-16): scoped work slugs (`project:<title>--<artist>`) and transliterated slugs, see
# src/flags.ts. The unit is rewritten and the service restarted on EVERY deploy, whereas
# /etc/odyssey-music.env is bootstrapped once: a value here reaches the running service at the next
# deploy, a value only in bootstrap-env.sh would never reach it. Rollback = set this to 0 and deploy
# (docs/plans/graph-integrity.md, "Bascule du drapeau (TRA-509)"). systemd gives EnvironmentFile=
# precedence over Environment=, so a line written in /etc/odyssey-music.env wins over this one.
Environment=ODYSSEY_SCOPED_RELEASE_SLUGS=1
ExecStart=/opt/odyssey-music/node_modules/.bin/tsx /opt/odyssey-music/src/server.ts
Restart=on-failure
RestartSec=3
User=root
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable odyssey-server.service
systemctl restart odyssey-server.service
sleep 3
systemctl is-active odyssey-server.service || (journalctl -u odyssey-server --no-pager -n 50; exit 1)

# >>> TRA-509 flag report
# Put the flag the running process really received in the deploy log. EnvironmentFile= beats
# Environment=, so a leftover line in /etc/odyssey-music.env would silently win over the unit above.
# PROC_ROOT / UNIT_FILE default to the real paths; test/scoped-slugs-deploy-flag.test.ts overrides them.
FLAG_NAME=ODYSSEY_SCOPED_RELEASE_SLUGS
PROC_ROOT="${PROC_ROOT:-/proc}"
UNIT_FILE="${UNIT_FILE:-/etc/systemd/system/odyssey-server.service}"
SERVICE_PID="$(systemctl show -p MainPID --value odyssey-server.service)"
EFFECTIVE_FLAG="<unreadable>"
if [[ "$SERVICE_PID" =~ ^[1-9][0-9]*$ && -r "$PROC_ROOT/$SERVICE_PID/environ" ]]; then
  EFFECTIVE_FLAG="$(tr '\0' '\n' < "$PROC_ROOT/$SERVICE_PID/environ" | sed -n "s/^${FLAG_NAME}=//p" | tail -n 1)"
  EFFECTIVE_FLAG="${EFFECTIVE_FLAG:-<unset>}"
fi
UNIT_FLAG="$(sed -n "s/^Environment=${FLAG_NAME}=//p" "$UNIT_FILE" | tail -n 1)"
UNIT_FLAG="${UNIT_FLAG:-<unset>}"
echo "  -> ${FLAG_NAME}=${EFFECTIVE_FLAG} in the running service (unit: ${UNIT_FLAG})"
if [[ "$EFFECTIVE_FLAG" != "$UNIT_FLAG" ]]; then
  echo "WARN: the running service has ${FLAG_NAME}=${EFFECTIVE_FLAG}, not the unit's ${UNIT_FLAG}:" >&2
  echo "      /etc/odyssey-music.env overrides the unit, or the service is not up." >&2
  # GitHub Actions annotation: ssh relays the remote stdout into the job log, where this line is
  # promoted to a visible warning on the run summary (a plain stderr line would stay buried in the log).
  echo "::warning title=${FLAG_NAME} mismatch::the running service has ${EFFECTIVE_FLAG}, the unit declares ${UNIT_FLAG} (/etc/odyssey-music.env override, or the service is not up)"
fi
# <<< TRA-509 flag report

# Nginx routing for /api/odyssey/ is owned by the dropcliffs deploy template
# (projects/dropcliffs/deploy/nginx.conf). Do NOT patch nginx in place here —
# dropcliffs deploys overwrite the file and silently wiped this route on
# 2026-05-14. Verify route is live; fail loud if it isn't. 2026-11-30 (TRA-868): recursive over sites-enabled/
# (vhost `dropcliffs` on the old server, `odyssey` on the new one), anchored so a commented-out route cannot pass.
if ! grep -RqE '^[[:space:]]*location /api/odyssey' /etc/nginx/sites-enabled/; then
  echo "ERROR: /api/odyssey route missing from live nginx config." >&2
  echo "Add it to projects/dropcliffs/deploy/nginx.conf and deploy dropcliffs." >&2
  exit 1
fi

# tsx warm-up can take 5-10s after restart; retry the health check instead of
# a single shot. Fail after ~30s.
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:18792/health; then
    echo
    break
  fi
  if [ "$i" -eq 10 ]; then
    echo "ERROR: server did not respond on :18792 after 30s" >&2
    journalctl -u odyssey-server --no-pager -n 50 >&2
    exit 1
  fi
  sleep 3
done
echo "==> odyssey-server deployed."
REMOTE

echo "==> Smoke test public origin"
curl -fsS "$PUBLIC_ORIGIN/api/odyssey/health"
echo
echo "==> Deploy complete."
