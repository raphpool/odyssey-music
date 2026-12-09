import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTmpDirsAfterEach, tmp } from "./helpers/pull-cache.js";

// deploy/target.env + deploy/target.sh (TRA-868). The helpers run in a real bash under `set -euo pipefail`
// like the scripts that source them; ssh, rsync and curl are fakes that record themselves.

removeTmpDirsAfterEach();

const targetSh = resolve("deploy/target.sh");
const SCRIPTS = [
	...["deploy-server", "bootstrap-env", "pull-cache", "sync-genre-cache"].map((n) => `deploy/${n}.sh`),
	...["deploy-web", "verify-e2e"].map((n) => `scripts/${n}.sh`),
];
const VALID = `# comment
	# indented comment

ODYSSEY_SSH_TARGET=deploy@203.0.113.7
ODYSSEY_PUBLIC_ORIGIN=https://odyssey.example.org
ODYSSEY_WEB_ROOT=/srv/odyssey/web`;

function targetFile(content: string): string {
	const path = join(tmp("deploy-target-"), "target.env");
	writeFileSync(path, `${content}\n`);
	return path;
}

function sh(body: string, env: Record<string, string> = {}) {
	return spawnSync(
		"bash",
		["-c", `set -euo pipefail; REPO_ROOT='${resolve(".")}'; source '${targetSh}'; ${body}`],
		{ encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } },
	);
}

const LOAD = 'load_deploy_target; echo "$SERVER|$PUBLIC_ORIGIN|$WEB_ROOT"';

describe("deploy/target.env", () => {
	it("holds exactly the three keys, at the current production values", () => {
		const lines = readFileSync(resolve("deploy/target.env"), "utf8")
			.split("\n")
			.filter((l) => l !== "" && !l.startsWith("#"));
		expect(lines).toEqual([
			"ODYSSEY_SSH_TARGET=root@2.31.165.114",
			"ODYSSEY_PUBLIC_ORIGIN=https://track1.ciree.studio",
			"ODYSSEY_WEB_ROOT=/var/www/odyssey/labs/odyssey",
		]);
		const r = sh(LOAD);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout.trim()).toBe(
			"root@2.31.165.114|https://track1.ciree.studio|/var/www/odyssey/labs/odyssey",
		);
	});

	// TRA-887: the switch leaves a single target; a stale next-server file would let a script aim at a host
	// the repository no longer describes.
	it("is the only target file: deploy/target.next.env is gone", () => {
		expect(existsSync(resolve("deploy/target.next.env"))).toBe(false);
	});

	// TRA-887: no file under deploy/ names the previous host any more, comments included.
	it("no file under deploy/ names the previous host", () => {
		const files = readdirSync(resolve("deploy"), { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => join(e.parentPath, e.name));
		expect(files.length).toBeGreaterThan(5);
		for (const file of files) {
			const text = readFileSync(file, "utf8");
			for (const literal of ["46.101.167.241", "dropcliffs.com", "/opt/dropcliffs"]) {
				expect(text, `${file} still contains ${literal}`).not.toContain(literal);
			}
		}
	});
});

describe("load_deploy_target", () => {
	it("reads ODYSSEY_TARGET_FILE instead of the committed file, CRLF included", () => {
		const r = sh(LOAD, { ODYSSEY_TARGET_FILE: targetFile(VALID.replace(/\n/g, "\r\n")) });
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout.trim()).toBe("deploy@203.0.113.7|https://odyssey.example.org|/srv/odyssey/web");
	});

	it("lets the caller's SERVER, PUBLIC_ORIGIN and TARGET win", () => {
		const r = sh(LOAD, {
			ODYSSEY_TARGET_FILE: targetFile(VALID),
			SERVER: "test@fake-server",
			PUBLIC_ORIGIN: "https://caller.example",
			TARGET: "/tmp/caller-root",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout.trim()).toBe("test@fake-server|https://caller.example|/tmp/caller-root");
	});

	it("does not source the file: a command in a value is never run", () => {
		const marker = join(tmp("deploy-target-"), "ran");
		const file = targetFile(VALID.replace("/srv/odyssey/web", `/srv/x;touch${marker}`));
		const r = sh(LOAD, { ODYSSEY_TARGET_FILE: file });
		expect(r.status).toBe(2);
		expect(existsSync(marker)).toBe(false);
	});

	// Replaces the line of `key` in VALID (removes it when `line` is undefined); `extra` is appended.
	const edit = (key: string, line?: string, extra = "") =>
		VALID.split("\n")
			.flatMap((l) => (l.startsWith(key) ? (line === undefined ? [] : [line]) : [l]))
			.concat(extra ? [extra] : [])
			.join("\n");
	const O = "ODYSSEY_PUBLIC_ORIGIN";
	const W = "ODYSSEY_WEB_ROOT";
	const S = "ODYSSEY_SSH_TARGET";

	it.each([
		["a missing ssh target", S, edit(S)],
		["a missing origin", O, edit(O)],
		["a missing web root", W, edit(W)],
		["a space in a value", W, edit(W, `${W}=/srv/my root`)],
		["an origin with a path", O, edit(O, `${O}=https://a.example/x`)],
		["an origin with a trailing slash", O, edit(O, `${O}=https://a.example/`)],
		["an http origin", O, edit(O, `${O}=http://a.example`)],
		["an ssh target without a user", S, edit(S, `${S}=203.0.113.7`)],
		["a relative web root", W, edit(W, `${W}=srv/odyssey`)],
		["a duplicated key", W, edit(W, undefined, `${W}=/srv/a\n${W}=/srv/b`)],
		[
			"a line that is not KEY=value",
			"export FOO=bar",
			edit(O, undefined, `export FOO=bar\n${O}=https://a.example`),
		],
	])("exits 2 naming the key on %s", (_name, mention, content) => {
		const r = sh(`${LOAD}; echo unreachable`, { ODYSSEY_TARGET_FILE: targetFile(content) });
		expect(r.status).toBe(2);
		expect(r.stderr).toContain(mention);
		expect(r.stdout).not.toContain("unreachable");
	});

	it("exits 2 naming the file when it is missing or a directory", () => {
		for (const file of ["/nonexistent/target.env", tmp("deploy-target-dir-")]) {
			const r = sh(LOAD, { ODYSSEY_TARGET_FILE: file });
			expect(r.status).toBe(2);
			expect(r.stderr).toContain(`'${file}' is not a readable file`);
		}
	});

	it("deploy_target_value prints the validated value of one key", () => {
		const r = sh(`deploy_target_value '${targetFile(VALID)}' ODYSSEY_WEB_ROOT`);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toBe("/srv/odyssey/web\n");
	});
});

describe("the six deploy scripts", () => {
	it.each(SCRIPTS)("%s no longer names the production host", (script) => {
		const text = readFileSync(resolve(script), "utf8");
		for (const literal of ["46.101.167.241", "dropcliffs.com", "/opt/dropcliffs"]) {
			expect(text, `${script} still contains ${literal}`).not.toContain(literal);
		}
	});

	it.each(SCRIPTS)("%s exits 2 before any ssh, rsync or curl on a broken target file", (script) => {
		const root = tmp("deploy-target-bin-");
		const bin = join(root, "bin");
		const calls = join(root, "calls.log");
		mkdirSync(bin);
		for (const name of ["ssh", "rsync", "curl"]) {
			writeFileSync(join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${calls}"\nexit 99\n`);
			chmodSync(join(bin, name), 0o755);
		}
		const r = spawnSync(
			"bash",
			[resolve(script), ...(script.endsWith("verify-e2e.sh") ? ["--mobile-smoke"] : [])],
			{
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					ODYSSEY_TARGET_FILE: targetFile(
						VALID.replace(/ODYSSEY_PUBLIC_ORIGIN=.*/, "ODYSSEY_PUBLIC_ORIGIN=https://a.example/x"),
					),
				},
			},
		);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("ODYSSEY_PUBLIC_ORIGIN");
		expect(existsSync(calls)).toBe(false);
	});
});

describe("the three SSH workflows", () => {
	it.each(["deploy", "sync-genre-cache", "pull-cache"])(
		"%s.yml no longer names the production host (TRA-869)",
		(name) => {
			const text = readFileSync(resolve(`.github/workflows/${name}.yml`), "utf8");
			for (const literal of ["46.101.167.241", "dropcliffs.com", "/opt/dropcliffs"]) {
				expect(text, `${name}.yml still contains ${literal}`).not.toContain(literal);
			}
		},
	);
});
