import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 2026-12-01 (D-R6, TRA-875): the web audio bridge is retired (/stream, /resolve, yt-dlp, ffmpeg, the
// stream-cache directory, the youtube/ sidecar). Why this guard exists: deploy scripts run as root on the
// server, so a leftover install line would silently reinstall dead tooling on every deploy, and a leftover
// STREAM_CACHE_DIR would keep configuring a directory nothing reads. Symptom it prevents: a fresh host
// provisioned with yt-dlp and ffmpeg again. It is the acceptance grep of the ticket, as a test, and it
// covers all of deploy/ (including files owned by other tickets), so a reintroduction anywhere there fails.

const REPO_ROOT = join(__dirname, "..");
const RETIRED = /yt-dlp|ffmpeg|stream-cache|STREAM_CACHE|youtube/i;

function filesUnder(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? filesUnder(join(directory, entry.name)) : [join(directory, entry.name)],
	);
}

const scanned = [
	...filesUnder(join(REPO_ROOT, "deploy")),
	join(REPO_ROOT, "ios/scripts/check.sh"),
	join(REPO_ROOT, "test/ios-check.test.ts"),
];

describe("retired audio bridge", () => {
	it("scans a non-trivial set of files (guards against a vacuous pass)", () => {
		expect(scanned.length).toBeGreaterThanOrEqual(8);
	});

	it("leaves no trace of yt-dlp, ffmpeg, stream-cache or the youtube sidecar in deploy/ and the mobile harness", () => {
		const offenders = scanned.flatMap((file) =>
			readFileSync(file, "utf8")
				.split("\n")
				.flatMap((line, index) =>
					RETIRED.test(line) ? [`${file.slice(REPO_ROOT.length + 1)}:${index + 1}`] : [],
				),
		);
		expect(offenders).toEqual([]);
	});

	it("bootstrap-env.sh writes ODYSSEY_CACHE_DIR and PORT as its only constants", () => {
		const bootstrap = readFileSync(join(REPO_ROOT, "deploy/bootstrap-env.sh"), "utf8");
		expect(bootstrap).toContain("ODYSSEY_CACHE_DIR=/opt/odyssey-music/cache");
		expect(bootstrap).toContain("PORT=18792");
		expect(bootstrap).not.toMatch(/STREAM_CACHE_DIR/);
	});
});
