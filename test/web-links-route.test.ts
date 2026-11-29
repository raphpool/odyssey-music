import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NodeCache } from "../src/cache.js";
import { readSidecar, sidecarPath } from "../src/streaming-links.js";
import type { ArtistNode, Slug } from "../src/types.js";

// TRA-863: the public web route GET /links/:slug must never expose `preview` (source, pick and resolved_at are
// "never served"), whatever the shared sidecar in cache/links/ holds. A preview is stored there by the mobile
// route (TRA-852). Real server + real NodeCache on a temp directory, like web-l10n-projection.test.ts.

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SPOTIFY = "https://open.spotify.com/artist/4Z8W4fKeB5YxbusRsdQVPb";
const APPLE = "https://music.apple.com/us/artist/fixture/1";
const RESOLVED_AT = "2026-11-20T10:00:00.000Z";

const PLAYABLE_PREVIEW = {
	url: "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview/v4/aa/bb/cc/p.m4a",
	apple_url: "https://music.apple.com/us/album/fixture/2?i=3",
	track_name: "Fixture Song",
	source: "itunes",
	pick: "artist_top",
	resolved_at: RESOLVED_AT,
};
const PREVIEW_MISS = { url: null, resolved_at: RESOLVED_AT };

const LINKS = { spotify: SPOTIFY, apple: APPLE, sources: { spotify: "musicbrainz", apple: "musicbrainz" } };

function artist(slug: string, name: string): ArtistNode {
	return {
		slug: slug as Slug,
		type: "artist",
		name,
		editorial_article: "A fixture artist article long enough to satisfy the cache schema. ".repeat(2),
		editorial_bio: "A fixture artist bio.",
		citations: [{ url: "https://example.com/fixture-artist" }],
		materialized_at: "2026-11-01T00:00:00.000Z",
		genres: [],
		labels: [],
		discography: [],
		notable_tracks: [],
		influences: [],
		influenced: [],
		collaborators: [],
		aliases: [],
		members: [],
		similar_artists: [],
	};
}

let directory: string;
let cacheDir: string;
let child: ChildProcess;
let port: number;
const logs = { stdout: "", stderr: "" };

async function availablePort(): Promise<number> {
	return new Promise((done, fail) => {
		const probe = createServer();
		probe.once("error", fail);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			if (!address || typeof address === "string") return fail(new Error("no port"));
			probe.close(() => done(address.port));
		});
	});
}

async function get(path: string): Promise<{ status: number; raw: string; body: Record<string, unknown> }> {
	const response = await fetch(`http://127.0.0.1:${port}${path}`);
	const raw = await response.text();
	return { status: response.status, raw, body: JSON.parse(raw) };
}

/** A fresh sidecar (a hit never expires): the route answers from it, with no network call. */
async function writeLinksSidecar(slug: string, extra: Record<string, unknown>): Promise<void> {
	const file = sidecarPath(cacheDir, slug);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify({ ...LINKS, resolvedAt: RESOLVED_AT, ...extra }), "utf8");
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "odyssey-web-links-"));
	cacheDir = join(directory, "cache");
	const cache = new NodeCache(cacheDir);
	for (const [slug, name] of [
		["artist:with-preview", "With Preview"],
		["artist:with-miss", "With Miss"],
		["artist:without-preview", "Without Preview"],
	] as const) {
		await cache.write(artist(slug, name));
	}
	await writeLinksSidecar("artist:with-preview", { preview: PLAYABLE_PREVIEW });
	await writeLinksSidecar("artist:with-miss", { preview: PREVIEW_MISS });
	await writeLinksSidecar("artist:without-preview", {});

	port = await availablePort();
	child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
		cwd: repositoryRoot,
		env: {
			...process.env,
			PORT: String(port),
			ODYSSEY_CACHE_DIR: cacheDir,
			MOBILE_STATE_DIR: join(directory, "mobile-state"),
			STREAM_CACHE_DIR: join(directory, "stream-cache"),
			GEMINI_API_KEY: "test-gemini-key",
			TAVILY_API_KEY: "test-tavily-key",
			FIRECRAWL_API_KEY: "test-firecrawl-key",
			MB_BASE_URL: "http://127.0.0.1:1",
		},
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	child.stdout?.on("data", (chunk: Buffer) => {
		logs.stdout += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		logs.stderr += chunk.toString("utf8");
	});
	for (let attempt = 0; attempt < 200; attempt += 1) {
		if (child.exitCode !== null) throw new Error(`server failed to start: ${logs.stderr || logs.stdout}`);
		try {
			if ((await get("/health")).status === 200) return;
		} catch {
			// tsx may need a moment before the listener exists.
		}
		await new Promise((done) => setTimeout(done, 50));
	}
	throw new Error(`server did not start: ${logs.stderr || logs.stdout}`);
}, 30_000);

afterAll(async () => {
	if (child?.pid !== undefined && child.exitCode === null) {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			child.kill("SIGKILL");
		}
	}
	await rm(directory, { recursive: true, force: true });
});

describe("GET /links/:slug (web route)", () => {
	it("holds a sidecar whose preview the module accepts (so the tests below are not vacuous)", async () => {
		expect((await readSidecar(cacheDir, "artist:with-preview"))?.preview).toMatchObject({
			url: PLAYABLE_PREVIEW.url,
			pick: "artist_top",
		});
		expect((await readSidecar(cacheDir, "artist:with-miss"))?.preview).toEqual(PREVIEW_MISS);
	});

	it("does not serve a stored playable preview", async () => {
		const res = await get("/links/artist%3Awith-preview");
		expect(res.status).toBe(200);
		expect(res.body).not.toHaveProperty("preview");
		expect(res.raw).not.toContain("audio-ssl.itunes.apple.com");
		expect(res.raw).not.toContain("Fixture Song");
		expect(res.raw).not.toContain("artist_top");
		expect(Object.keys(res.body)).toEqual(["slug", "spotify", "apple", "sources", "resolvedAt"]);
		expect(res.body).toEqual({ slug: "artist:with-preview", ...LINKS, resolvedAt: RESOLVED_AT });
	});

	it("does not serve a stored preview miss either", async () => {
		const res = await get("/links/artist%3Awith-miss");
		expect(res.status).toBe(200);
		expect(res.body).not.toHaveProperty("preview");
		expect(Object.keys(res.body)).toEqual(["slug", "spotify", "apple", "sources", "resolvedAt"]);
	});

	it("answers a sidecar without preview byte for byte as before (same keys, same order)", async () => {
		const res = await get("/links/artist%3Awithout-preview");
		expect(res.status).toBe(200);
		expect(res.raw).toBe(
			JSON.stringify({ slug: "artist:without-preview", ...LINKS, resolvedAt: RESOLVED_AT }),
		);
	});
});
