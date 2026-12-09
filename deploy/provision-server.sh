#!/usr/bin/env bash
set -euo pipefail
# Service layer of the Odyssey web server (TRA-878): state directories, /root/.ssh/authorized_keys, the nginx site
# rendered from deploy/nginx/*.conf.tmpl and its Let's Encrypt certificate. OS layer: deploy/server/cloud-init.yaml;
# the service: deploy/deploy-server.sh, which never touches nginx or certificates. Replaying it changes nothing.
# Usage: ODYSSEY_TARGET_FILE=<target file of a new server> bash deploy/provision-server.sh [--tls-staging]
#        bash deploy/provision-server.sh --current-target [--tls-staging]   # the host of deploy/target.env
# (TRA-881 provisioned track1.ciree.studio through deploy/target.next.env, removed by the switch TRA-887.)
# Env: ODYSSEY_TARGET_FILE, SERVER/PUBLIC_ORIGIN/TARGET (overrides, see deploy/target.sh), TLS_EMAIL (Let's Encrypt
#      account address, first certificate only).
# Exits 2 before any change on a bad target, when no key of deploy/server/authorized_keys is in the ssh agent
# (lock-out guard), or with no certificate and no TLS_EMAIL (first check of the remote block; ssh returns it).
# --tls-staging uses the staging CA (untrusted: the smoke test skips verification). A later run without it keeps that
# certificate; replace it with `certbot delete --cert-name <domain>` on the server, then run this again.

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$REPO_ROOT/deploy/target.sh"
LC_ALL=C # so the [a-z] ranges below never match by locale collation

TLS_STAGING=0
CURRENT_TARGET=0
for arg in "$@"; do
	case "$arg" in
		--tls-staging) TLS_STAGING=1 ;;
		--current-target) CURRENT_TARGET=1 ;;
		*)
			echo "Usage: bash deploy/provision-server.sh [--current-target] [--tls-staging] (unknown '$arg')" >&2
			exit 2
			;;
	esac
done
# This script replaces authorized_keys and the whole nginx site of its target, and deploy/target.env names the
# production in service: forgetting ODYSSEY_TARGET_FILE before the switch would have provisioned the old server and
# dropped its keys (review of PR #780, 2026-12-07). Aiming at it takes an explicit flag, like --allow-non-main.
if [[ -z "${ODYSSEY_TARGET_FILE:-}" && $CURRENT_TARGET -eq 0 ]]; then
	echo "ERROR: no ODYSSEY_TARGET_FILE: this would provision deploy/target.env, the production in service." >&2
	echo "       Set ODYSSEY_TARGET_FILE to the target file of a new server, or pass --current-target." >&2
	exit 2
fi

load_deploy_target # SERVER, PUBLIC_ORIGIN, WEB_ROOT; exits 2 naming the file and the key on a bad target
# The templates need the bare host. A caller's PUBLIC_ORIGIN or TARGET bypasses target.sh, so check again:
# envsubst would render an empty or odd value without failing.
ODYSSEY_DOMAIN="${PUBLIC_ORIGIN#https://}"
if [[ ! "$ODYSSEY_DOMAIN" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]]; then
	echo "ERROR: '$PUBLIC_ORIGIN' does not give a host name for nginx and certbot" >&2
	exit 2
fi
if [[ ! "$WEB_ROOT" =~ ^/[A-Za-z0-9._/-]+$ || "$WEB_ROOT/" == */../* ]]; then
	echo "ERROR: web root '$WEB_ROOT' is not an absolute path without '..'" >&2
	exit 2
fi
TLS_EMAIL="${TLS_EMAIL:-}"
if [[ -n "$TLS_EMAIL" && ! "$TLS_EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]]; then
	echo "ERROR: TLS_EMAIL '$TLS_EMAIL' is not an email address" >&2
	exit 2
fi

# Prints the base64 blob of the public key on a line of authorized_keys or of `ssh-add -L` (an option list may
# come first); returns 1 when the line holds none. The blob alone identifies a key: comments differ.
key_blob() {
	local word previous="" words=()
	read -r -a words <<<"$1"
	for word in ${words[@]+"${words[@]}"}; do
		if [[ "$previous" =~ ^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$ &&
			"$word" =~ ^AAAA[A-Za-z0-9+/]+={0,3}$ ]]; then
			printf '%s\n' "$word"
			return 0
		fi
		previous="$word"
	done
	return 1
}

# Lock-out guard: the file replaces /root/.ssh/authorized_keys as a whole, so at least one of its keys must be the
# one this run connects with. The CI key is never in Raphael's agent; his own key is.
KEYS_FILE="$REPO_ROOT/deploy/server/authorized_keys"
file_blobs=$'\n'
line_number=0
while IFS= read -r line || [[ -n "$line" ]]; do
	line_number=$((line_number + 1))
	# The bytes are written as they are: sshd would not read a key whose line ends in a carriage return.
	if [[ "$line" == *$'\r'* ]]; then
		echo "ERROR: $KEYS_FILE line $line_number ends in CRLF: save the file with LF line ends" >&2
		exit 2
	fi
	if [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]]; then continue; fi
	if ! blob="$(key_blob "$line")"; then
		echo "ERROR: $KEYS_FILE line $line_number is not a public key line" >&2
		exit 2
	fi
	file_blobs+="$blob"$'\n'
done <"$KEYS_FILE"
if [[ "$file_blobs" == $'\n' ]]; then
	echo "ERROR: $KEYS_FILE holds no public key yet: writing it would lock everyone out of the server" >&2
	exit 2
fi
agent_keys="$(ssh-add -L 2>/dev/null)" || agent_keys=""
loaded=0
while IFS= read -r line; do
	if blob="$(key_blob "$line")" && [[ "$file_blobs" == *$'\n'"$blob"$'\n'* ]]; then loaded=1; break; fi
done <<<"$agent_keys"
if [[ $loaded -eq 0 ]]; then
	echo "ERROR: none of the keys of $KEYS_FILE is loaded in your ssh agent (ssh-add -L)." >&2
	echo "       Writing the file could lock you out of the server: load your key with ssh-add, then run again." >&2
	exit 2
fi

# Nothing here is secret (public keys, host, path, address), so the values travel as plain environment
# assignments on the ssh command line, each quoted for the remote shell; the heredoc itself stays quoted.
b64() { base64 <"$1" | tr -d '\n'; }
AUTHORIZED_KEYS_B64="$(b64 "$KEYS_FILE")"
BOOTSTRAP_SITE_B64="$(b64 "$REPO_ROOT/deploy/nginx/odyssey-bootstrap.conf.tmpl")"
FINAL_SITE_B64="$(b64 "$REPO_ROOT/deploy/nginx/odyssey.conf.tmpl")"
remote_env=""
for pair in "ODYSSEY_DOMAIN=$ODYSSEY_DOMAIN" "ODYSSEY_WEB_ROOT=$WEB_ROOT" "TLS_EMAIL=$TLS_EMAIL" \
	"TLS_STAGING=$TLS_STAGING" "AUTHORIZED_KEYS_B64=$AUTHORIZED_KEYS_B64" \
	"BOOTSTRAP_SITE_B64=$BOOTSTRAP_SITE_B64" "FINAL_SITE_B64=$FINAL_SITE_B64"; do
	printf -v quoted '%q' "${pair#*=}"
	remote_env+="${pair%%=*}=$quoted "
done

echo "==> Provisioning $SERVER for https://$ODYSSEY_DOMAIN"
ssh "$SERVER" "${remote_env}bash -s" <<'REMOTE'
set -euo pipefail
# bash -s reads this block from stdin: commands that could read stdin get </dev/null so they cannot swallow it.
# FS_ROOT prefixes every path below: never set on the server, set by test/provision-server.test.ts.
FS_ROOT="${FS_ROOT:-}"
for name in ODYSSEY_DOMAIN ODYSSEY_WEB_ROOT AUTHORIZED_KEYS_B64 BOOTSTRAP_SITE_B64 FINAL_SITE_B64; do
	if [[ -z "${!name:-}" ]]; then echo "ERROR: $name is empty" >&2; exit 2; fi
done
CERT="/etc/letsencrypt/live/$ODYSSEY_DOMAIN/fullchain.pem"
if [[ ! -f "$FS_ROOT$CERT" && -z "${TLS_EMAIL:-}" ]]; then
	echo "ERROR: no certificate yet ($CERT): set TLS_EMAIL, the Let's Encrypt account address" >&2
	exit 2
fi

if command -v cloud-init >/dev/null 2>&1; then
	echo "  -> waiting for cloud-init"
	status=0
	cloud-init status --wait </dev/null || status=$?
	# 2 means done with recoverable errors (deprecated keys, warnings): the packages are there.
	if [[ $status -eq 2 ]]; then
		echo "WARN: cloud-init finished with recoverable errors, see cloud-init status --long" >&2
	elif [[ $status -ne 0 ]]; then
		echo "ERROR: cloud-init failed (status $status): fix the server before provisioning it" >&2
		exit 1
	fi
fi

echo "  -> state directories and authorized_keys"
install -d -m 0755 "$FS_ROOT/opt/odyssey-music" "$FS_ROOT$ODYSSEY_WEB_ROOT" "$FS_ROOT/var/www/letsencrypt"
install -d -m 0700 "$FS_ROOT/var/lib/track1-mobile"
install -d -m 0700 "$FS_ROOT/root/.ssh"
# Written beside the target and renamed over it: a half-written file is never the one sshd reads.
keys_tmp="$(mktemp "$FS_ROOT/root/.ssh/authorized_keys.XXXXXX")"
printf '%s' "$AUTHORIZED_KEYS_B64" | base64 -d >"$keys_tmp" || { rm -f "$keys_tmp"; exit 1; }
chmod 600 "$keys_tmp"
mv -f "$keys_tmp" "$FS_ROOT/root/.ssh/authorized_keys"

SITE=/etc/nginx/sites-available/odyssey
ENABLED="$FS_ROOT/etc/nginx/sites-enabled"
# Renders one template as the odyssey site, enables it alone, tests the whole configuration, then reloads. When
# nginx -t refuses it, the site file and both links are put back as they were and nothing is reloaded: a later
# reload (the certbot deploy hook included) must never meet a broken configuration.
install_site() {
	local backup had_link=0
	# Rendered before anything moves, so a failing envsubst or base64 leaves nginx untouched.
	printf '%s' "$1" | base64 -d | envsubst '${ODYSSEY_DOMAIN} ${ODYSSEY_WEB_ROOT}' >"$FS_ROOT$SITE.new"
	backup="$(mktemp -d)"
	if [[ -e "$FS_ROOT$SITE" ]]; then cp -p "$FS_ROOT$SITE" "$backup/site"; fi
	if [[ -L "$ENABLED/odyssey" ]]; then had_link=1; fi
	if [[ -e "$ENABLED/default" || -L "$ENABLED/default" ]]; then mv "$ENABLED/default" "$backup/default"; fi
	mv -f "$FS_ROOT$SITE.new" "$FS_ROOT$SITE"
	ln -sfn "$SITE" "$ENABLED/odyssey"
	if ! nginx -t; then
		if [[ -e "$backup/site" ]]; then mv -f "$backup/site" "$FS_ROOT$SITE"; else rm -f "$FS_ROOT$SITE"; fi
		if [[ $had_link -eq 0 ]]; then rm -f "$ENABLED/odyssey"; fi
		if [[ -e "$backup/default" || -L "$backup/default" ]]; then mv "$backup/default" "$ENABLED/default"; fi
		rm -rf "$backup"
		echo "ERROR: nginx -t refused the new site; the previous configuration is back, nginx was not reloaded" >&2
		exit 1
	fi
	rm -rf "$backup"
	systemctl reload nginx
}

# The bootstrap site only serves the ACME challenge: with a certificate already there it is skipped, since
# rendering it on a replay would drop the 443 server between two reloads.
if [[ ! -f "$FS_ROOT$CERT" ]]; then
	echo "  -> bootstrap site, then a certificate for $ODYSSEY_DOMAIN"
	install_site "$BOOTSTRAP_SITE_B64"
	# --webroot, never --nginx: certbot must not edit a file this script renders. The deploy hook is kept in the
	# renewal configuration, so the certbot.timer of the package reloads nginx after each renewal.
	certbot_args=(certonly --webroot -w /var/www/letsencrypt -d "$ODYSSEY_DOMAIN" -m "$TLS_EMAIL"
		--agree-tos --non-interactive --deploy-hook "systemctl reload nginx")
	if [[ "${TLS_STAGING:-0}" == 1 ]]; then certbot_args+=(--staging); fi
	certbot "${certbot_args[@]}" </dev/null
fi
echo "  -> final site"
install_site "$FINAL_SITE_B64"
systemctl enable nginx
REMOTE

# / answers 302 to the page only once the final site serves the certificate.
echo "==> Smoke test https://$ODYSSEY_DOMAIN/"
insecure=()
if [[ $TLS_STAGING -eq 1 ]]; then insecure=(--insecure); fi
code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 ${insecure[@]+"${insecure[@]}"} "https://$ODYSSEY_DOMAIN/")" ||
	true
if [[ "$code" != 302 ]]; then
	echo "ERROR: https://$ODYSSEY_DOMAIN/ answered '$code', expected 302 (000: no answer or untrusted certificate)" >&2
	exit 1
fi
echo "==> Provisioning complete."
