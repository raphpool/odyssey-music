import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTmpDirsAfterEach, tmp } from "./helpers/pull-cache.js";

// deploy/bootstrap-env.sh (TRA-879). No real host and no real secret: the script runs from a scratch tree
// (symlinks to the real deploy/ files next to a fixture .env of fake values). A fake `ssh` records its
// arguments and stdin, then runs the remote command locally, with /etc/odyssey-music.env redirected into a
// scratch directory and a fake `systemctl` first on PATH.

removeTmpDirsAfterEach();

const REMOTE = "/etc/odyssey-music.env";
const HOST = "deploy@203.0.113.7";
const KEYS = [
	"GEMINI_API_KEY=fake-gemini-01",
	"TAVILY_API_KEY=fake-tavily-02",
	"FIRECRAWL_API_KEY=fake-fire-03",
];
const CONSTANTS = ["ODYSSEY_CACHE_DIR=/opt/odyssey-music/cache", "PORT=18792"];
const OPTIONAL = `MOBILE_PUSH_ENABLED MOBILE_APNS_PUSH_ENABLED APNS_KEY_ID APNS_TEAM_ID APNS_PRIVATE_KEY_PATH
	APNS_TOPIC_PREVIEW APNS_TOPIC_PRODUCTION EXPO_ACCESS_TOKEN ODYSSEY_ON_DEMAND_IMAGES ODYSSEY_PREVIEWS MB_USER_AGENT`;
const APNS = ["APNS_KEY_ID=FAKEKEYID06", "APNS_TOPIC_PRODUCTION=fake.topic.production"];
const UA = "MB_USER_AGENT=odyssey-test/1.0 ( https://example.invalid/fake-agent )";
const lines = (...l: string[]) => `${l.join("\n")}\n`;
// Unordered, with keys the server must not get: local PORT and cache dir, retired and unit-owned keys.
const ENV = lines(
	"# local settings",
	...KEYS.slice(0, 2),
	"GOOGLE_API_KEY=fake-google-04",
	UA,
	"PORT=9999",
	APNS[1] as string,
	"",
	"EXPO_ACCESS_TOKEN=",
	"STREAM_CACHE_DIR=/fake/stream-dir",
	"ODYSSEY_SCOPED_RELEASE_SLUGS=fake-flag-05",
	...KEYS.slice(2),
	"ODYSSEY_CACHE_DIR=./fake-local-cache",
	APNS[0] as string,
);
const EXPECTED = lines(...KEYS, ...CONSTANTS, ...APNS, UA);
// The fake `date` below prints STAMP: the replaced file is kept under this name (review of PR #777).
const STAMP = "20261207T221500Z";
const BACKUP = `${REMOTE}.${STAMP}.bak`;
const WRITE = `umask 077; rm -f ${REMOTE}.tmp; cat > ${REMOTE}.tmp && { [ ! -f ${REMOTE} ] || { cp ${REMOTE} ${BACKUP} && echo '  -> previous file kept as ${BACKUP}'; }; } && mv -f ${REMOTE}.tmp ${REMOTE}`;
const BACKUP_NAME = `odyssey-music.env.${STAMP}.bak`;

interface Setup {
	env?: string | null; // null: no .env at all
	args?: string[];
	remote?: string; // content of the remote file before the run
	active?: boolean;
	restartFails?: boolean;
	sshExit?: number;
	before?: (remoteDir: string) => void;
}

function run(setup: Setup = {}) {
	const root = tmp("bootstrap-env-");
	const [bin, calls, remote] = ["bin", "calls", "remote"].map((d) => join(root, d)) as [
		string,
		string,
		string,
	];
	for (const dir of [bin, calls, remote, join(root, "deploy")]) mkdirSync(dir);
	for (const f of ["bootstrap-env.sh", "target.sh"])
		symlinkSync(resolve("deploy", f), join(root, "deploy", f));
	const target = join(root, "target.env");
	writeFileSync(
		target,
		`ODYSSEY_SSH_TARGET=${HOST}\nODYSSEY_PUBLIC_ORIGIN=https://a.example\nODYSSEY_WEB_ROOT=/a\n`,
	);
	if (setup.env !== null) writeFileSync(join(root, ".env"), setup.env ?? ENV);
	const remoteFile = join(remote, "odyssey-music.env");
	if (setup.remote !== undefined) writeFileSync(remoteFile, setup.remote, { mode: 0o600 });
	setup.before?.(remote);
	const exe = (name: string, body: string) =>
		writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
	exe(
		"ssh",
		`n=1; while [ -e "${calls}/$n.args" ]; do n=$((n + 1)); done
printf '%s\\0' "$@" > "${calls}/$n.args"
cat > "${calls}/$n.stdin"
${setup.sshExit === undefined ? "" : `exit ${setup.sshExit}`}
shift
exec bash -c "$(printf '%s' "$*" | sed "s#${REMOTE}#${remoteFile}#g")" < "${calls}/$n.stdin"`,
	);
	exe("date", `[ "$*" = "-u +%Y%m%dT%H%M%SZ" ] && echo ${STAMP}`);
	exe(
		"systemctl",
		`echo "$*" >> "${calls}/systemctl.log"; [ "$1" != is-active ] || exit ${setup.active ? 0 : 3}
[ "$1" != restart ] || exit ${setup.restartFails ? 1 : 0}`,
	);
	const result = spawnSync("bash", [join(root, "deploy", "bootstrap-env.sh"), ...(setup.args ?? [])], {
		encoding: "utf8",
		input: "",
		env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, ODYSSEY_TARGET_FILE: target },
	});
	const read = (f: string) => readFileSync(join(calls, f), "utf8");
	const ssh = readdirSync(calls)
		.filter((f) => f.endsWith(".args"))
		.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
		.map((f) => ({ args: read(f).split("\0").slice(0, -1), stdin: read(f.replace(".args", ".stdin")) }));
	const systemctl = existsSync(join(calls, "systemctl.log"))
		? read("systemctl.log").split("\n").slice(0, -1)
		: [];
	const text = () => readFileSync(remoteFile, "utf8");
	return { ...result, ssh, systemctl, remote, remoteFile, text };
}

describe("deploy/bootstrap-env.sh: an existing remote file", () => {
	it("stops with 3 before any write when --force is absent", () => {
		const r = run({ remote: "OLD=1\n" });
		expect(r.status, r.stderr).toBe(3);
		expect(r.ssh.map((c) => c.args)).toEqual([[HOST, `test -s ${REMOTE}`]]);
		expect(r.text()).toBe("OLD=1\n");
		expect(r.stderr).toContain("--force");
	});

	it("is replaced whole with --force, without the existence check", () => {
		const r = run({ remote: "OLD=1\n", args: ["--force"] });
		expect(r.status, r.stderr).toBe(0);
		expect(r.ssh.map((c) => c.args[1])).not.toContain(`test -s ${REMOTE}`);
		expect(r.text()).toBe(EXPECTED);
	});

	// 2026-12-07, review of PR #777: --force is the only way to rotate a key on a provisioned server, and the
	// APNS_* and EXPO_ACCESS_TOKEN keys live nowhere else; a replaced file without a copy lost them for good.
	it("keeps the replaced file as a timestamped 600 copy and names it on stdout", () => {
		const r = run({ remote: "OLD=1\nAPNS_TEAM_ID=fake-server-only-11\n", args: ["--force"] });
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(join(r.remote, BACKUP_NAME), "utf8")).toBe(
			"OLD=1\nAPNS_TEAM_ID=fake-server-only-11\n",
		);
		expect(statSync(join(r.remote, BACKUP_NAME)).mode & 0o777).toBe(0o600);
		expect(r.stdout).toContain(BACKUP_NAME);
		expect(r.stdout).not.toMatch(/fake/i);
	});

	it("writes nothing when the check itself fails (ssh exit 255)", () => {
		const r = run({ sshExit: 255 });
		expect(r.status).toBe(1);
		expect(r.ssh).toHaveLength(1);
		expect(existsSync(r.remoteFile)).toBe(false);
	});
});

describe("deploy/bootstrap-env.sh: content sent on stdin", () => {
	it("sends the three keys, the two constants, then the allowlisted keys .env sets, nothing else", () => {
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		expect(r.ssh.filter((c) => c.stdin !== "")).toEqual([{ args: [HOST, WRITE], stdin: EXPECTED }]);
		expect(r.text()).toBe(EXPECTED);
		expect(readdirSync(r.remote)).toEqual(["odyssey-music.env"]);
	});

	it("follows the allowlist order, whatever the order in .env", () => {
		const optional = OPTIONAL.split(/\s+/).map((k) => `${k}=fake-${k.toLowerCase()}`);
		const r = run({ env: lines(...[...KEYS, ...optional].reverse()) });
		expect(r.status, r.stderr).toBe(0);
		expect(optional).toHaveLength(11);
		expect(r.text()).toBe(lines(...KEYS, ...CONSTANTS, ...optional));
	});

	it("puts no .env value in ssh's arguments, on stdout or on stderr", () => {
		const r = run({ active: true });
		expect(r.status, r.stderr).toBe(0);
		const values = ENV.split("\n").flatMap((l) =>
			/^[A-Z_]+=./.test(l) ? [l.slice(l.indexOf("=") + 1)] : [],
		);
		expect(values).toHaveLength(11);
		const visible = [...r.ssh.flatMap((c) => c.args), r.stdout, r.stderr].join("\n");
		for (const value of values) expect(visible).not.toContain(value);
	});

	// The quotes are fine on a key that never leaves this host: only forwarded values are restricted.
	it("parses .env without sourcing it: a command in a value is never run", () => {
		const marker = join(tmp("bootstrap-env-marker-"), "ran");
		const r = run({ env: `${ENV}HOOK="$(touch ${marker})"\n` });
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(marker)).toBe(false);
	});

	const drop = (key: string) => ENV.replace(new RegExp(`^${key}=.*\\n`, "m"), "");
	it.each<[string, string, string | null, string[]?]>([
		["a missing GEMINI_API_KEY", "GEMINI_API_KEY", drop("GEMINI_API_KEY")],
		["a missing TAVILY_API_KEY", "TAVILY_API_KEY", drop("TAVILY_API_KEY")],
		["an empty FIRECRAWL_API_KEY", "FIRECRAWL_API_KEY", ENV.replace(KEYS[2] as string, "FIRECRAWL_API_KEY=")],
		["a quoted value", ":2: GEMINI_API_KEY", ENV.replace(KEYS[0] as string, 'GEMINI_API_KEY="fake-q-07"')],
		[
			"an inline comment",
			":2: GEMINI_API_KEY",
			ENV.replace(KEYS[0] as string, "GEMINI_API_KEY=fake-c-10 # fake note"),
		],
		["a duplicated key", "APNS_KEY_ID", `${ENV}APNS_KEY_ID=fake-dup-08\n`],
		["a line that is not KEY=value", ":15:", `${ENV}export fake-line-09\n`],
		["a missing .env", ".env", null],
		["an unknown argument", "usage", ENV, ["--yes"]],
	])("exits 2 before any ssh on %s, naming the line or key, never the value", (_n, mention, env, args) => {
		const r = run({ env, args: args ?? [] });
		expect(r.status).toBe(2);
		expect(r.ssh).toEqual([]);
		expect(r.stderr).toContain(mention);
		expect(r.stderr).not.toMatch(/fake/i);
	});
});

describe("deploy/bootstrap-env.sh: remote write and restart", () => {
	it("creates the file in 600 under umask 077, through a temporary file renamed in place", () => {
		const r = run({
			args: ["--force"],
			before: (dir) => {
				writeFileSync(join(dir, "odyssey-music.env"), "OLD=1\n", { mode: 0o644 });
				writeFileSync(join(dir, "odyssey-music.env.tmp"), "STALE=1\n", { mode: 0o644 });
			},
		});
		expect(r.status, r.stderr).toBe(0);
		expect(statSync(r.remoteFile).mode & 0o777).toBe(0o600);
		expect(readdirSync(r.remote).sort()).toEqual(["odyssey-music.env", BACKUP_NAME]);
		expect(statSync(join(r.remote, BACKUP_NAME)).mode & 0o777).toBe(0o600);
		expect(r.text()).toBe(EXPECTED);
	});

	it("keeps the old file and restarts nothing when the write fails", () => {
		const r = run({
			remote: "OLD=1\n",
			args: ["--force"],
			active: true,
			before: (dir) => mkdirSync(join(dir, "odyssey-music.env.tmp")),
		});
		expect(r.status).toBe(1);
		expect(r.text()).toBe("OLD=1\n");
		expect(r.systemctl).toEqual([]);
	});

	it("says the file was written when the restart fails", () => {
		const r = run({ active: true, restartFails: true });
		expect(r.status).toBe(1);
		expect(r.text()).toBe(EXPECTED);
		expect(r.stderr).toContain("restarting odyssey-server.service failed");
	});

	it.each([
		[true, ["is-active --quiet odyssey-server.service", "restart odyssey-server.service"]],
		[false, ["is-active --quiet odyssey-server.service"]],
	])("with the service active=%s, restarts it only if it is active", (active, expected) => {
		const r = run({ active });
		expect(r.status, r.stderr).toBe(0);
		expect(r.systemctl).toEqual(expected);
	});
});
