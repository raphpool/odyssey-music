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

// The --exclude arguments of the rsync that copies the checkout to /opt/odyssey-music.
function sourceRsyncExcludes(): string[] {
	const start = script.indexOf("rsync -az --delete \\");
	const end = script.indexOf('"$REPO_ROOT/" "$SERVER:/opt/odyssey-music/"', start);
	expect(start, "the source rsync of deploy-server.sh").toBeGreaterThan(-1);
	expect(end, "its destination line").toBeGreaterThan(start);
	return [...script.slice(start, end).matchAll(/--exclude='([^']+)'/g)].map((m) => `--exclude=${m[1]}`);
}

describe("deploy-server.sh source rsync", () => {
	it("never copies .env or .env.* to the server, and still copies the code", () => {
		const src = tmp("deploy-rsync-src-");
		const dst = tmp("deploy-rsync-dst-");
		mkdirSync(join(src, "src"), { recursive: true });
		writeFileSync(join(src, "src/server.ts"), "export {};\n");
		writeFileSync(join(src, ".env"), "GEMINI_API_KEY=not-a-real-key\n");
		writeFileSync(join(src, ".env.local"), "TAVILY_API_KEY=not-a-real-key\n");
		writeFileSync(join(src, ".env.example"), "GEMINI_API_KEY=\n");

		const r = spawnSync("rsync", ["-a", "--delete", ...sourceRsyncExcludes(), `${src}/`, `${dst}/`], {
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(dst, "src/server.ts"))).toBe(true);
		for (const name of [".env", ".env.local", ".env.example"]) {
			expect(existsSync(join(dst, name)), name).toBe(false);
		}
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
