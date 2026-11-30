#!/usr/bin/env bash
# Sourced by every deploy script once REPO_ROOT is known (TRA-868, 2026-11-30). Reads deploy/target.env,
# the only file that names the production host. The file is parsed, never sourced (an unvalidated file would
# be arbitrary shell); a missing or malformed key exits 2 naming the file and the key, before any
# ssh/rsync/curl call. Safe under `set -euo pipefail`.

# Prints the validated value of KEY in FILE. Returns 2 (message on stderr) if the file has a line that is
# neither blank, a comment nor KEY=value, or if KEY is missing, duplicated or malformed.
deploy_target_value() {
	local LC_ALL=C # so [a-z] never matches uppercase under a locale-collating regex
	local file="${1:-}" want="${2:-}" line="" k v n=0 value="" pattern=""
	if [[ ! -f "$file" || ! -r "$file" ]]; then
		echo "ERROR: deploy target file '$file' is not a readable file" >&2
		return 2
	fi
	while IFS= read -r line || [[ -n "$line" ]]; do
		line="${line%$'\r'}" # a CRLF file would otherwise fail the regex on a line that looks valid
		if [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]]; then
			continue
		fi
		if [[ ! "$line" =~ ^[A-Z_]+=[^[:space:]]+$ ]]; then
			echo "ERROR: '$file' has a line that is not KEY=value, a comment or blank: '$line'" >&2
			return 2
		fi
		k="${line%%=*}"
		v="${line#*=}"
		if [[ "$k" == "$want" ]]; then
			n=$((n + 1))
			value="$v"
		fi
	done <"$file"
	if [[ "$n" -ne 1 ]]; then
		echo "ERROR: '$file' must define $want exactly once (found $n)" >&2
		return 2
	fi
	case "$want" in
		ODYSSEY_SSH_TARGET) pattern='^[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+$' ;;
		# No path and no trailing slash: callers append their own "/api/...".
		ODYSSEY_PUBLIC_ORIGIN) pattern='^https://[a-z0-9.-]+$' ;;
		ODYSSEY_WEB_ROOT) pattern='^/[A-Za-z0-9._/-]+$' ;;
	esac
	if [[ -n "$pattern" && ! "$value" =~ $pattern ]]; then
		echo "ERROR: '$file': $want has a malformed value '$value' (expected $pattern)" >&2
		return 2
	fi
	printf '%s\n' "$value"
}

# Sets SERVER, PUBLIC_ORIGIN and WEB_ROOT. A value already set by the caller wins (the tests and the
# workflows run the scripts with SERVER=... and a fake ssh/rsync in front of PATH); deploy-web.sh keeps
# its historical TARGET override.
load_deploy_target() {
	local file="${ODYSSEY_TARGET_FILE:-$REPO_ROOT/deploy/target.env}" key value
	for key in ODYSSEY_SSH_TARGET ODYSSEY_PUBLIC_ORIGIN ODYSSEY_WEB_ROOT; do
		value="$(deploy_target_value "$file" "$key")" || exit 2
		printf -v "$key" '%s' "$value"
	done
	SERVER="${SERVER:-$ODYSSEY_SSH_TARGET}"
	PUBLIC_ORIGIN="${PUBLIC_ORIGIN:-$ODYSSEY_PUBLIC_ORIGIN}"
	WEB_ROOT="${TARGET:-$ODYSSEY_WEB_ROOT}"
}
