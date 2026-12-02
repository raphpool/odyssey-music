import { spawnSync } from "node:child_process";
import {
	chmodSync,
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
const REQUIRED = ["GEMINI_API_KEY=fake-gemini-0001", "TAVILY_API_KEY=fake-tavily-0002"];
const FIRECRAWL = "FIRECRAWL_API_KEY=fake-firecrawl-0003";
const CONSTANTS = ["ODYSSEY_CACHE_DIR=/opt/odyssey-music/cache", "PORT=18792"];
const OPTIONAL = [
	...["MOBILE_PUSH_ENABLED", "MOBILE_APNS_PUSH_ENABLED", "APNS_KEY_ID", "APNS_TEAM_ID"],
	...["APNS_PRIVATE_KEY_PATH", "APNS_TOPIC_PREVIEW", "APNS_TOPIC_PRODUCTION", "EXPO_ACCESS_TOKEN"],
	...["ODYSSEY_ON_DEMAND_IMAGES", "ODYSSEY_PREVIEWS", "MB_USER_AGENT"],
];
// Unordered, with keys the server must not receive (local PORT and cache dir, retired or unit-owned keys).
const ENV = `# local settings
${REQUIRED[0]}
GOOGLE_API_KEY=fake-google-0004
MB_USER_AGENT=odyssey-test/1.0 ( https://example.invalid/fake-agent )
${REQUIRED[1]}
PORT=9999
APNS_TOPIC_PRODUCTION=fake.topic.production

EXPO_ACCESS_TOKEN=
${FIRECRAWL}
STREAM_CACHE_DIR=/fake/stream-dir
ODYSSEY_SCOPED_RELEASE_SLUGS=fake-flag-0005
ODYSSEY_CACHE_DIR=./fake-local-cache
APNS_KEY_ID=FAKEKEYID0006
`;
const lines = (...l: string[]) => `${l.join("\n")}\n`;
const EXPECTED = lines(
	...REQUIRED,
	FIRECRAWL,
	...CONSTANTS,
	"APNS_KEY_ID=FAKEKEYID0006",
	"APNS_TOPIC_PRODUCTION=fake.topic.production",
	"MB_USER_AGENT=odyssey-test/1.0 ( https://example.invalid/fake-agent )",
);
const WRITE = `umask 077; rm -f ${REMOTE}.tmp; cat > ${REMOTE}.tmp && mv -f ${REMOTE}.tmp ${REMOTE}`;

interface Setup {
	env?: string | null;
	args?: string[];
	/** Content of the remote file before the run; absent when undefined. */
	remote?: string;
	active?: boolean;
	sshExit?: number;
	before?: (remoteDir: string) => void;
}

function fake(path: string, body: string): void {
	writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
	chmodSync(path, 0o755);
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
		lines(`ODYSSEY_SSH_TARGET=${HOST}`, "ODYSSEY_PUBLIC_ORIGIN=https://a.example", "ODYSSEY_WEB_ROOT=/srv/a"),
	);
	if (setup.env !== null) writeFileSync(join(root, ".env"), setup.env ?? ENV);
	const remoteFile = join(remote, "odyssey-music.env");
	if (setup.remote !== undefined) writeFileSync(remoteFile, setup.remote, { mode: 0o600 });
	setup.before?.(remote);
	fake(
		join(bin, "ssh"),
		`n=1; while [ -e "${calls}/$n.args" ]; do n=$((n + 1)); done
printf '%s\\0' "$@" > "${calls}/$n.args"
cat > "${calls}/$n.stdin"
${setup.sshExit === undefined ? "" : `exit ${setup.sshExit}`}
shift
exec bash -c "$(printf '%s' "$*" | sed "s#${REMOTE}#${remoteFile}#g")" < "${calls}/$n.stdin"`,
	);
	fake(
		join(bin, "systemctl"),
		`echo "$*" >> "${calls}/systemctl.log"; [ "$1" != is-active ] || exit ${setup.active ? 0 : 3}`,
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
	return { ...result, ssh, systemctl, remote, remoteFile };
}

const remoteText = (r: ReturnType<typeof run>) => readFileSync(r.remoteFile, "utf8");
const envValues = (env: string) =>
	env.split("\n").flatMap((l) => (/^[A-Z_]+=./.test(l) ? [l.slice(l.indexOf("=") + 1)] : []));

describe("deploy/bootstrap-env.sh: an existing remote file", () => {
	it("stops with 3 before any write when --force is absent", () => {
		const r = run({ remote: "OLD=1\n" });
		expect(r.status, r.stderr).toBe(3);
		expect(r.ssh.map((c) => c.args)).toEqual([[HOST, `test -s ${REMOTE}`]]);
		expect(remoteText(r)).toBe("OLD=1\n");
		expect(r.stderr).toContain("--force");
	});

	it("is replaced whole with --force, without the existence check", () => {
		const r = run({ remote: "OLD=1\n", args: ["--force"] });
		expect(r.status, r.stderr).toBe(0);
		expect(r.ssh.map((c) => c.args[1])).not.toContain(`test -s ${REMOTE}`);
		expect(remoteText(r)).toBe(EXPECTED);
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
		const writes = r.ssh.filter((c) => c.stdin !== "");
		expect(writes.map((c) => c.args)).toEqual([[HOST, WRITE]]);
		expect(writes[0]?.stdin).toBe(EXPECTED);
		expect(remoteText(r)).toBe(EXPECTED);
	});

	it("follows the allowlist order, whatever the order in .env", () => {
		const optional = OPTIONAL.map((k) => `${k}=fake-${k.toLowerCase()}`);
		const r = run({ env: lines(...[...optional].reverse(), FIRECRAWL, ...REQUIRED) });
		expect(r.status, r.stderr).toBe(0);
		expect(remoteText(r)).toBe(lines(...REQUIRED, FIRECRAWL, ...CONSTANTS, ...optional));
	});

	it("puts no .env value in ssh's arguments, on stdout or on stderr", () => {
		const r = run({ active: true });
		expect(r.status, r.stderr).toBe(0);
		const values = envValues(ENV);
		expect(values.length).toBeGreaterThan(8);
		const visible = [...r.ssh.flatMap((c) => c.args), r.stdout, r.stderr].join("\n");
		for (const value of values) expect(visible).not.toContain(value);
	});

	it("parses .env without sourcing it: a command in a value is never run", () => {
		const marker = join(tmp("bootstrap-env-marker-"), "ran");
		const r = run({ env: `${ENV}HOOK=$(touch ${marker})\n` });
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(marker)).toBe(false);
	});

	const without = (key: string) => ENV.replace(new RegExp(`^${key}=.*\\n`, "m"), "");
	it.each<[string, string, string | null, string[]?]>([
		["a missing GEMINI_API_KEY", "GEMINI_API_KEY", without("GEMINI_API_KEY")],
		["a missing TAVILY_API_KEY", "TAVILY_API_KEY", without("TAVILY_API_KEY")],
		["an empty FIRECRAWL_API_KEY", "FIRECRAWL_API_KEY", ENV.replace(FIRECRAWL, "FIRECRAWL_API_KEY=")],
		[
			"a quoted value",
			":2: GEMINI_API_KEY",
			ENV.replace(REQUIRED[0] as string, 'GEMINI_API_KEY="fake-q-0007"'),
		],
		["a duplicated key", "APNS_KEY_ID", `${ENV}APNS_KEY_ID=fake-dup-0008\n`],
		["a line that is not KEY=value", ":15:", `${ENV}export fake-line-0009\n`],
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

describe("deploy/bootstrap-env.sh: remote write", () => {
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
		expect(readdirSync(r.remote)).toEqual(["odyssey-music.env"]);
		expect(remoteText(r)).toBe(EXPECTED);
	});

	it("keeps the old file and restarts nothing when the write fails", () => {
		const r = run({
			remote: "OLD=1\n",
			args: ["--force"],
			active: true,
			before: (dir) => mkdirSync(join(dir, "odyssey-music.env.tmp")),
		});
		expect(r.status).toBe(1);
		expect(remoteText(r)).toBe("OLD=1\n");
		expect(r.systemctl).toEqual([]);
	});
});

describe("deploy/bootstrap-env.sh: restart", () => {
	it.each([
		[true, ["is-active --quiet odyssey-server.service", "restart odyssey-server.service"]],
		[false, ["is-active --quiet odyssey-server.service"]],
	])("with the service active=%s, restarts it only if it is active", (active, expected) => {
		const r = run({ active });
		expect(r.status, r.stderr).toBe(0);
		expect(r.systemctl).toEqual(expected);
		expect(remoteText(r)).toBe(EXPECTED);
	});
});
