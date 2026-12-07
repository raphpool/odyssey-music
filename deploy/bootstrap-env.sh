#!/usr/bin/env bash
set -euo pipefail
# One-time bootstrap of /etc/odyssey-music.env on the droplet.
#
# Run this manually from a trusted host (e.g. a maintainer's laptop) whenever
# the API keys change or on a fresh droplet. The auto-deploy workflow does NOT
# touch /etc/odyssey-music.env — the file is the single source of truth and
# lives only on the droplet.
#
# Usage:
#   bash deploy/bootstrap-env.sh [--force]
#
# Reads $REPO_ROOT/.env (must contain GEMINI_API_KEY / TAVILY_API_KEY /
# FIRECRAWL_API_KEY) and writes /etc/odyssey-music.env on $SERVER with
# 0600 perms. Restarts odyssey-server after to pick up new values.

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$REPO_ROOT/deploy/target.sh"
load_deploy_target # TRA-868: SERVER comes from deploy/target.env, the caller's SERVER wins

# TRA-879 (2026-12-02): the file used to be rewritten whole with three keys (a rerun on production erased the
# MOBILE_*, APNS_* and EXPO_ACCESS_TOKEN keys added there by hand), passed on ssh's command line (visible in `ps`).
# Now an existing file needs --force (exit 3 otherwise), the content is complete and it travels on ssh's stdin
# only. Exit 2: a usage error or a missing required key; the service restarts only if it is running.
die() {
	echo "ERROR: $2" >&2
	exit "$1"
}
FORCE=0
[[ "$*" == "--force" ]] && FORCE=1
[[ $# -eq 0 || $FORCE -eq 1 ]] || die 2 "usage: bash deploy/bootstrap-env.sh [--force]"

ENV_FILE="$REPO_ROOT/.env"
REMOTE_FILE=/etc/odyssey-music.env
REQUIRED=(GEMINI_API_KEY TAVILY_API_KEY FIRECRAWL_API_KEY)
# The optional keys production sets (push, APNs, Expo, feature flags of src/env.ts, src/server.ts, src/flags.ts,
# and MB_USER_AGENT of src/config.ts), written in this order when .env sets them to a non-empty value. Nothing else
# in .env leaves this host: the other src/config.ts settings keep their code defaults in production, PORT and
# ODYSSEY_CACHE_DIR are the production constants below, the release-slug flag lives in the systemd unit (TRA-509).
OPTIONAL=(MOBILE_PUSH_ENABLED MOBILE_APNS_PUSH_ENABLED APNS_KEY_ID APNS_TEAM_ID APNS_PRIVATE_KEY_PATH
	APNS_TOPIC_PREVIEW APNS_TOPIC_PRODUCTION EXPO_ACCESS_TOKEN ODYSSEY_ON_DEMAND_IMAGES ODYSSEY_PREVIEWS MB_USER_AGENT)

# Sets DOTENV_<KEY> for each required or optional key of .env. Same grammar as deploy/target.env (target.sh):
# parsed, never sourced (nothing is expanded or run); a line is blank, a comment or KEY=value. Unlike target.env a
# value may be empty (the key is then skipped) or hold inner spaces (MB_USER_AGENT does). Errors name the line and
# the key, never the value. No associative array: macOS runs bash 3.2.
read_env_file() {
	local LC_ALL=C line="" key value n=0 seen=" "
	for key in "${REQUIRED[@]}" "${OPTIONAL[@]}"; do unset "DOTENV_$key"; done
	while IFS= read -r line || [[ -n "$line" ]]; do
		n=$((n + 1))
		line="${line%$'\r'}"
		[[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
		[[ "$line" =~ ^[A-Z_][A-Z0-9_]*= ]] || die 2 "$ENV_FILE:$n: not KEY=value, a comment or blank (line not shown)"
		key="${line%%=*}"
		value="${line#*=}"
		case " ${REQUIRED[*]} ${OPTIONAL[*]} " in *" $key "*) ;; *) continue ;; esac
		[[ "$seen" != *" $key "* ]] || die 2 "$ENV_FILE:$n: $key is already set on an earlier line"
		# systemd strips quotes, backslashes and edge spaces from an EnvironmentFile value while deploy-server.sh
		# greps the raw line: refusing them keeps both readings identical. An inline " # note" is refused too: the
		# sourced .env of the old script dropped it, systemd keeps it in the value (2026-12-07, review of PR #777).
		case "$value" in *[\"\'\\[:cntrl:]]* | [[:space:]]* | *[[:space:]] | *[[:space:]]#*)
			die 2 "$ENV_FILE:$n: $key: no quotes, backslashes, control characters, edge spaces or inline comments (value not shown)" ;;
		esac
		seen+="$key "
		printf -v "DOTENV_$key" '%s' "$value"
	done <"$ENV_FILE"
}

[[ -f "$ENV_FILE" && -r "$ENV_FILE" ]] || die 2 "missing $ENV_FILE (need ${REQUIRED[*]})"
read_env_file
content="" names=""
for key in "${REQUIRED[@]}"; do
	ref="DOTENV_$key"
	[[ -n "${!ref:-}" ]] || die 2 "$key is missing or empty in $ENV_FILE"
	content+="$key=${!ref}"$'\n'
done
# One constant per line: test/nginx-template.test.ts (TRA-877) pins this `PORT=` line to nginx's proxy_pass and
# deploy-server.sh's health check (2026-12-07: written on one line with the cache dir, the pin found no PORT).
content+="ODYSSEY_CACHE_DIR=/opt/odyssey-music/cache
PORT=18792
"
for key in "${OPTIONAL[@]}"; do
	ref="DOTENV_$key"
	if [[ -n "${!ref:-}" ]]; then
		content+="$key=${!ref}"$'\n'
		names+=" $key"
	fi
done

if [[ $FORCE -eq 0 ]]; then
	status=0
	ssh "$SERVER" "test -s $REMOTE_FILE" </dev/null || status=$?
	[[ $status -ne 0 ]] || die 3 "$REMOTE_FILE exists on $SERVER; --force replaces it whole (keys not in .env are dropped, the previous file is kept as $REMOTE_FILE.<UTC time>.bak)"
	[[ $status -eq 1 ]] || die 1 "could not check $REMOTE_FILE on $SERVER (ssh exit $status); nothing written"
fi

echo "==> Writing $REMOTE_FILE on $SERVER: ${REQUIRED[*]} ODYSSEY_CACHE_DIR PORT$names"
# One command, the content on its stdin: no value on any command line. umask 077 creates the temporary file
# in 0600 (rm -f first: a leftover would keep its own mode); mv swaps it in atomically, so the service never
# reads a half-written file and a failed write leaves the previous one in place.
# The replaced file is copied first, in 0600 under the same umask, to a timestamped name (2026-12-07, review of
# PR #777): --force is the only way to rotate a key on a provisioned server, and keys such as APNS_* and
# EXPO_ACCESS_TOKEN live nowhere else, so a replacement without a copy lost them for good. A fixed name would be
# overwritten by the next --force run.
backup="$REMOTE_FILE.$(date -u +%Y%m%dT%H%M%SZ).bak"
printf '%s' "$content" | ssh "$SERVER" \
	"umask 077; rm -f $REMOTE_FILE.tmp; cat > $REMOTE_FILE.tmp && { [ ! -f $REMOTE_FILE ] || { cp $REMOTE_FILE $backup && echo '  -> previous file kept as $backup'; }; } && mv -f $REMOTE_FILE.tmp $REMOTE_FILE" ||
	die 1 "writing $REMOTE_FILE on $SERVER failed; the previous file, if any, is unchanged"

ssh "$SERVER" 'if systemctl is-active --quiet odyssey-server.service; then
  echo "  -> restarting odyssey-server.service to pick up new env"
  systemctl restart odyssey-server.service
fi' </dev/null || die 1 "$REMOTE_FILE was written on $SERVER but restarting odyssey-server.service failed"

echo "==> Bootstrap complete."
