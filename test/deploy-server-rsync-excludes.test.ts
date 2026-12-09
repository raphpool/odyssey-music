import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTmpDirsAfterEach, tmp } from "./helpers/pull-cache.js";

// 2026-12-08 (TRA-910): deploy/deploy-server.sh copied the checkout to /opt/odyssey-music without excluding .env,
// so a deploy from a checkout holding one shipped the API keys to the server with the local file mode. This test
// runs a real local rsync with the excludes the script declares, on a fixture checkout.

removeTmpDirsAfterEach();

const script = readFileSync(resolve("deploy/deploy-server.sh"), "utf8");

// The --exclude and --filter arguments of the rsync that copies the checkout to /opt/odyssey-music.
function sourceRsyncExcludes(): string[] {
	const start = script.indexOf("rsync -az --delete \\");
	const end = script.indexOf('"$REPO_ROOT/" "$SERVER:/opt/odyssey-music/"', start);
	expect(start, "the source rsync of deploy-server.sh").toBeGreaterThan(-1);
	expect(end, "its destination line").toBeGreaterThan(start);
	return [...script.slice(start, end).matchAll(/--(exclude|filter)='([^']+)'/g)].map(
		(m) => `--${m[1]}=${m[2]}`,
	);
}

function runRsync(src: string, dst: string) {
	return spawnSync("rsync", ["-a", "--delete", ...sourceRsyncExcludes(), `${src}/`, `${dst}/`], {
		encoding: "utf8",
	});
}

const ENV_FILES = [".env", ".env.local", ".env.example"];

describe("deploy-server.sh source rsync", () => {
	it("never copies .env or .env.* to the server, and still copies the code", () => {
		const src = tmp("deploy-rsync-src-");
		const dst = tmp("deploy-rsync-dst-");
		mkdirSync(join(src, "src"), { recursive: true });
		writeFileSync(join(src, "src/server.ts"), "export {};\n");
		writeFileSync(join(src, ".env"), "GEMINI_API_KEY=not-a-real-key\n");
		writeFileSync(join(src, ".env.local"), "TAVILY_API_KEY=not-a-real-key\n");
		writeFileSync(join(src, ".env.example"), "GEMINI_API_KEY=\n");

		const r = runRsync(src, dst);
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(dst, "src/server.ts"))).toBe(true);
		for (const name of ENV_FILES) {
			expect(existsSync(join(dst, name)), name).toBe(false);
		}
	});

	// Review of PR #784: an --exclude also protects the receiver's file from --delete, so a .env shipped by an
	// earlier deploy would have survived every later one. The sender-only hide rule lets --delete remove it.
	it("removes a .env left on the server by an earlier deploy, but keeps the server cache", () => {
		const src = tmp("deploy-rsync-src-");
		const dst = tmp("deploy-rsync-dst-");
		writeFileSync(join(src, ".env"), "GEMINI_API_KEY=not-a-real-key\n");
		mkdirSync(join(dst, "cache/nodes"), { recursive: true });
		writeFileSync(join(dst, "cache/nodes/kept.json"), "{}\n");
		for (const name of ENV_FILES) {
			writeFileSync(join(dst, name), "LEAKED=1\n");
		}

		const r = runRsync(src, dst);
		expect(r.status, r.stderr).toBe(0);
		for (const name of ENV_FILES) {
			expect(existsSync(join(dst, name)), name).toBe(false);
		}
		expect(existsSync(join(dst, "cache/nodes/kept.json"))).toBe(true);
	});

	// 2026-12-09 (TRA-911): run from the usual checkout, the script would have shipped .claude/worktrees (14 GB of
	// repository copies, ignored by .git/info/exclude only, so the dirty guard never sees it) to a 40 GB disk.
	it("never copies .claude/ to the server, and still copies the code", () => {
		const src = tmp("deploy-rsync-src-");
		const dst = tmp("deploy-rsync-dst-");
		mkdirSync(join(src, "src"), { recursive: true });
		writeFileSync(join(src, "src/server.ts"), "export {};\n");
		mkdirSync(join(src, ".claude/worktrees/x/src"), { recursive: true });
		writeFileSync(join(src, ".claude/worktrees/x/src/a.ts"), "export {};\n");
		writeFileSync(join(src, ".claude/settings.json"), "{}\n");

		const r = runRsync(src, dst);
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(dst, "src/server.ts"))).toBe(true);
		expect(existsSync(join(dst, ".claude"))).toBe(false);
	});

	it("removes a .claude/ left on the server by an earlier deploy, but keeps the server cache", () => {
		const src = tmp("deploy-rsync-src-");
		const dst = tmp("deploy-rsync-dst-");
		mkdirSync(join(src, ".claude/worktrees"), { recursive: true });
		mkdirSync(join(dst, ".claude/worktrees/old"), { recursive: true });
		writeFileSync(join(dst, ".claude/worktrees/old/a.ts"), "export {};\n");
		mkdirSync(join(dst, "cache/nodes"), { recursive: true });
		writeFileSync(join(dst, "cache/nodes/kept.json"), "{}\n");

		const r = runRsync(src, dst);
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(dst, ".claude"))).toBe(false);
		expect(existsSync(join(dst, "cache/nodes/kept.json"))).toBe(true);
	});

	it("keeps the existing excludes", () => {
		expect(sourceRsyncExcludes()).toEqual(
			expect.arrayContaining([
				"--exclude=.git",
				"--exclude=node_modules",
				"--exclude=cache",
				"--exclude=mobile-state",
			]),
		);
	});
});
