import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AppleAlbumSong, type AppleCandidate, type AppleEntity, cleanAppleUrl } from "../src/itunes.js";
import {
	appleSearchUrl,
	LINKABLE_TYPES,
	needsPreviewResolution,
	PREVIEWABLE_TYPES,
	type PreviewLink,
	type ResolveLinksInput,
	readSidecar,
	resolveStreamingLinks,
	type StreamingLinks,
	type StreamingLinksDeps,
	safeServiceUrl,
	sidecarPath,
	spotifySearchUrl,
} from "../src/streaming-links.js";
import { nameMatchScore } from "../src/text-match.js";

describe("LINKABLE_TYPES", () => {
	it("covers the three streamable node types only", () => {
		expect([...LINKABLE_TYPES].sort()).toEqual(["artist", "project", "track"]);
	});
	it("excludes genre and label, which have no streaming counterpart", () => {
		expect(LINKABLE_TYPES.has("genre")).toBe(false);
		expect(LINKABLE_TYPES.has("label")).toBe(false);
	});
});

describe("search URLs", () => {
	it("puts the artist first so the query reads like a listener would type it", () => {
		expect(spotifySearchUrl("Kid A", "Radiohead")).toBe(
			"https://open.spotify.com/search/Radiohead%20Kid%20A",
		);
	});
	it("works without a known artist", () => {
		expect(spotifySearchUrl("Aphex Twin")).toBe("https://open.spotify.com/search/Aphex%20Twin");
	});
	it("encodes characters that would break the URL", () => {
		expect(spotifySearchUrl("Sur le fil", "Yann Tiersen")).toContain("Yann%20Tiersen%20Sur%20le%20fil");
		expect(appleSearchUrl("Rock & Roll", "Led Zeppelin")).toContain(
			"term=Led%20Zeppelin%20Rock%20%26%20Roll",
		);
	});
});

describe("safeServiceUrl", () => {
	// MusicBrainz url-rels are user-editable third-party data and land in an <a href>.
	it("rejects a javascript: url that name-drops the service host", () => {
		expect(safeServiceUrl("javascript:alert(document.domain)//open.spotify.com", "spotify")).toBeNull();
	});
	it("rejects a foreign host that merely contains the service host as a substring", () => {
		expect(safeServiceUrl("https://evil.example/pwn?ref=open.spotify.com", "spotify")).toBeNull();
		expect(safeServiceUrl("https://open.spotify.com.evil.example/x", "spotify")).toBeNull();
	});
	it("rejects plaintext http", () => {
		expect(safeServiceUrl("http://open.spotify.com/artist/x", "spotify")).toBeNull();
	});
	it("rejects the other service's url", () => {
		expect(safeServiceUrl("https://music.apple.com/us/artist/x/1", "spotify")).toBeNull();
	});
	it("accepts the real thing", () => {
		expect(safeServiceUrl("https://open.spotify.com/artist/0uCCBpmg6MrPb1KY2msceF", "spotify")).toBe(
			"https://open.spotify.com/artist/0uCCBpmg6MrPb1KY2msceF",
		);
		expect(safeServiceUrl("https://music.apple.com/us/artist/aphex-twin/39883194", "apple")).toBe(
			"https://music.apple.com/us/artist/aphex-twin/39883194",
		);
	});
	it("handles null and garbage without throwing", () => {
		expect(safeServiceUrl(null, "spotify")).toBeNull();
		expect(safeServiceUrl("not a url", "apple")).toBeNull();
	});
});

describe("cleanAppleUrl", () => {
	it("keeps ?i=, which is what makes a song URL a song URL", () => {
		// Regression: stripping the whole query turned every track link into a
		// link to the parent album.
		expect(cleanAppleUrl("https://music.apple.com/us/album/windowlicker/281953326?i=281953327&uo=4")).toBe(
			"https://music.apple.com/us/album/windowlicker/281953326?i=281953327",
		);
	});
	it("drops the tracking params", () => {
		expect(cleanAppleUrl("https://music.apple.com/us/artist/aphex-twin/39883194?uo=4")).toBe(
			"https://music.apple.com/us/artist/aphex-twin/39883194",
		);
	});
	it("rejects a URL that is not an Apple Music page", () => {
		expect(cleanAppleUrl("https://example.com/us/album/x/1?i=2")).toBeNull();
		expect(cleanAppleUrl("not a url")).toBeNull();
	});
});

describe("sidecarPath", () => {
	it("keeps type and slug body in the filename", () => {
		expect(sidecarPath("/c", "artist:aphex-twin")).toBe(join("/c", "links", "artist-aphex-twin.json"));
	});
	it("sanitizes characters that are not filename-safe", () => {
		expect(sidecarPath("/c", "track:sur/le fil")).toBe(join("/c", "links", "track-sur_le_fil.json"));
	});
	it("gives different types different files for the same body", () => {
		expect(sidecarPath("/c", "artist:burial")).not.toBe(sidecarPath("/c", "track:burial"));
	});
	it("cannot escape the cache directory through the type prefix", () => {
		// The type half also lands in the filename; unsanitized, this resolved to
		// /etc/passwd-x.json.
		expect(sidecarPath("/c", "../../etc/passwd:x")).toBe(join("/c", "links", "______etc_passwd-x.json"));
		expect(sidecarPath("/c", "..:evil")).toBe(join("/c", "links", "__-evil.json"));
	});
	it("cannot escape the cache directory through the slug body", () => {
		expect(sidecarPath("/c", "artist:../../../oops")).toBe(join("/c", "links", "artist-_________oops.json"));
	});
});

/** Write a sidecar straight to disk, the way resolveStreamingLinks would. */
async function seedSidecar(dir: string, slug: string, body: unknown): Promise<string> {
	const file = sidecarPath(dir, slug);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, JSON.stringify(body));
	return file;
}

describe("readSidecar", () => {
	it("returns null when no sidecar exists", async () => {
		const dir = await mkdtemp(join(tmpdir(), "odyssey-links-"));
		expect(await readSidecar(dir, "artist:nobody")).toBeNull();
	});

	it("round-trips a resolved sidecar", async () => {
		const dir = await mkdtemp(join(tmpdir(), "odyssey-links-"));
		await seedSidecar(dir, "artist:burial", {
			spotify: "https://open.spotify.com/artist/0uCCBpmg6MrPb1KY2msceF",
			apple: null,
			sources: { spotify: "musicbrainz" },
			resolvedAt: "2026-08-17T00:00:00.000Z",
		});
		const got = await readSidecar(dir, "artist:burial");
		expect(got?.spotify).toBe("https://open.spotify.com/artist/0uCCBpmg6MrPb1KY2msceF");
		expect(got?.apple).toBeNull();
		expect(got?.sources.spotify).toBe("musicbrainz");
	});

	it("coerces a malformed sidecar instead of leaking junk to the client", async () => {
		const dir = await mkdtemp(join(tmpdir(), "odyssey-links-"));
		await seedSidecar(dir, "track:x", { spotify: 42, apple: ["nope"] });
		const got = await readSidecar(dir, "track:x");
		expect(got?.spotify).toBeNull();
		expect(got?.apple).toBeNull();
		expect(got?.sources).toEqual({});
	});

	it("caches a miss so an unmatchable node is not re-resolved forever", async () => {
		const dir = await mkdtemp(join(tmpdir(), "odyssey-links-"));
		const file = await seedSidecar(dir, "track:white-label", {
			spotify: null,
			apple: null,
			sources: {},
			resolvedAt: "2026-08-17T00:00:00.000Z",
		});
		const got = await readSidecar(dir, "track:white-label");
		// A miss must read back as a real cache entry, not as an absence —
		// otherwise the resolver re-hits both APIs on every page view.
		expect(got).not.toBeNull();
		expect(got?.spotify).toBeNull();
		expect(JSON.parse(await readFile(file, "utf8")).resolvedAt).toBeTruthy();
	});
});

describe("nameMatchScore as the Apple-candidate gate", () => {
	it("rejects the wrong volume of a series (iTunes' favourite mistake)", () => {
		// Real case: searching "Selected Ambient Works 85-92" returns Volume II first.
		expect(
			nameMatchScore(
				"Selected Ambient Works Volume II Aphex Twin",
				"Selected Ambient Works 85–92",
				"Aphex Twin",
			),
		).not.toBeNull();
		// The gate alone cannot separate these; scoring must prefer the closer title.
		const vol2 =
			nameMatchScore("Selected Ambient Works Volume II", "Selected Ambient Works 85–92", undefined) ?? 0;
		const exact =
			nameMatchScore("Selected Ambient Works 85-92", "Selected Ambient Works 85–92", undefined) ?? 0;
		expect(exact).toBeGreaterThan(vol2);
	});

	it("rejects a same-title record by a different artist", () => {
		expect(nameMatchScore("Untitled — Some Other Band", "Untitled", "Autechre")).toBeNull();
	});

	it("accepts an exact artist match", () => {
		expect(nameMatchScore("Boards of Canada", "Boards of Canada", undefined)).not.toBeNull();
	});

	it("rejects an unrelated artist with a shared word", () => {
		expect(nameMatchScore("Board of Directors", "Boards of Canada", undefined)).toBeNull();
	});
});

// ─── Previews (TRA-851) ───────────────────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const PREVIEW_URL = "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview/v4/aa/bb/cc/p.m4a";
const APPLE_SONG = "https://music.apple.com/us/album/windowlicker/281953326?i=281953327";
const APPLE_ALBUM = "https://music.apple.com/us/album/drukqs/42";

const hit = (over: Partial<PreviewLink> = {}): PreviewLink => ({
	url: PREVIEW_URL,
	apple_url: APPLE_SONG,
	track_name: "Windowlicker",
	source: "itunes",
	pick: "song",
	resolved_at: new Date().toISOString(),
	...over,
});

function albumSong(trackNumber: number, trackName: string, discNumber = 1): AppleAlbumSong {
	return {
		trackId: 1000 + trackNumber,
		trackName,
		url: `https://music.apple.com/us/album/${trackName.toLowerCase()}/42?i=${1000 + trackNumber}`,
		discNumber,
		trackNumber,
		previewUrl: `https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview/v4/${trackNumber}.m4a`,
	};
}

interface Calls {
	search: Array<{ entity: AppleEntity; term: string }>;
	lookup: number[];
	mbFind: string[];
	mbFetch: string[];
}

/** Fake external frontiers that count their calls. Anything not given a handler answers "nothing found". */
function fakeDeps(handlers: {
	search?: (entity: AppleEntity, term: string) => AppleCandidate[];
	songs?: (collectionId: number) => AppleAlbumSong[];
}): { deps: StreamingLinksDeps; calls: Calls } {
	const calls: Calls = { search: [], lookup: [], mbFind: [], mbFetch: [] };
	const deps: StreamingLinksDeps = {
		searchAppleEntities: async (entity, term) => {
			calls.search.push({ entity, term });
			return handlers.search?.(entity, term) ?? [];
		},
		lookupAlbumSongs: async (collectionId) => {
			calls.lookup.push(collectionId);
			return handlers.songs?.(collectionId) ?? [];
		},
		findArtistMbidByName: async (name) => {
			calls.mbFind.push(name);
			return null;
		},
		fetchArtistStreamingLinksMb: async (mbid) => {
			calls.mbFetch.push(mbid);
			return { spotify: null, apple: null };
		},
	};
	return { deps, calls };
}

async function freshDir(): Promise<string> {
	return mkdtemp(join(tmpdir(), "odyssey-links-"));
}

async function onDisk(dir: string, slug: string): Promise<Record<string, unknown>> {
	return JSON.parse(await readFile(sidecarPath(dir, slug), "utf8")) as Record<string, unknown>;
}

const trackInput = (cacheDir: string, over: Partial<ResolveLinksInput> = {}): ResolveLinksInput => ({
	slug: "track:windowlicker",
	type: "track",
	name: "Windowlicker",
	artistName: "Aphex Twin",
	cacheDir,
	previews: true,
	...over,
});

const projectInput = (cacheDir: string, over: Partial<ResolveLinksInput> = {}): ResolveLinksInput => ({
	slug: "project:drukqs",
	type: "project",
	name: "Drukqs",
	artistName: "Aphex Twin",
	cacheDir,
	previews: true,
	...over,
});

const artistInput = (cacheDir: string, over: Partial<ResolveLinksInput> = {}): ResolveLinksInput => ({
	slug: "artist:aphex-twin",
	type: "artist",
	name: "Aphex Twin",
	cacheDir,
	previews: true,
	...over,
});

/**
 * How a caller that did not opt in looks: `previews: false`, or no `previews` key at all (every caller
 * written before TRA-851). The builders above default to `previews: true`, which is the opt-in.
 */
const NOT_OPTED_IN: ReadonlyArray<[string, (input: ResolveLinksInput) => ResolveLinksInput]> = [
	["previews: false", (input) => ({ ...input, previews: false })],
	[
		"no previews key",
		(input) => {
			const { previews: _omitted, ...rest } = input;
			return rest;
		},
	],
];

const songCandidate: AppleCandidate = {
	url: APPLE_SONG,
	id: 281953327,
	title: "Windowlicker",
	artistName: "Aphex Twin",
	collectionId: 281953326,
	previewUrl: PREVIEW_URL,
};

const albumCandidate: AppleCandidate = {
	url: APPLE_ALBUM,
	id: 42,
	title: "Drukqs",
	artistName: "Aphex Twin",
	collectionId: 42,
};

describe("PREVIEWABLE_TYPES", () => {
	it("has the same members as LINKABLE_TYPES", () => {
		expect([...PREVIEWABLE_TYPES].sort()).toEqual([...LINKABLE_TYPES].sort());
	});
});

describe("needsPreviewResolution", () => {
	const base: StreamingLinks = {
		spotify: null,
		apple: null,
		sources: {},
		resolvedAt: "2026-11-01T00:00:00.000Z",
	};
	const now = Date.parse("2026-11-29T12:00:00.000Z");
	const miss = (resolved_at: string): StreamingLinks => ({ ...base, preview: { url: null, resolved_at } });

	it("is true when the sidecar was written before previews existed", () => {
		expect(needsPreviewResolution(base, now)).toBe(true);
	});
	it("is true for a miss older than the TTL", () => {
		expect(needsPreviewResolution(miss(new Date(now - 8 * DAY_MS).toISOString()), now)).toBe(true);
	});
	it("is false for a recent miss", () => {
		expect(needsPreviewResolution(miss(new Date(now - DAY_MS).toISOString()), now)).toBe(false);
	});
	it("is false for a hit, however old: a resolved preview does not expire", () => {
		const old = hit({ resolved_at: new Date(now - 365 * DAY_MS).toISOString() });
		expect(needsPreviewResolution({ ...base, preview: old }, now)).toBe(false);
	});
	it("is true when the miss timestamp is unreadable", () => {
		expect(needsPreviewResolution(miss("not a date"), now)).toBe(true);
	});
});

describe("readSidecar and preview", () => {
	const links = { spotify: null, apple: null, sources: {}, resolvedAt: "2026-11-01T00:00:00.000Z" };

	it("reads a malformed preview as absent", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:x", { ...links, preview: "garbage" });
		const got = await readSidecar(dir, "track:x");
		expect(got).not.toBeNull();
		expect(got).not.toHaveProperty("preview");
	});

	it("keeps a valid hit as it is", async () => {
		const dir = await freshDir();
		const preview = hit();
		await seedSidecar(dir, "track:x", { ...links, preview });
		expect((await readSidecar(dir, "track:x"))?.preview).toEqual(preview);
	});

	it("keeps a valid miss as it is", async () => {
		const dir = await freshDir();
		const preview = { url: null, resolved_at: "2026-11-20T00:00:00.000Z" };
		await seedSidecar(dir, "track:x", { ...links, preview });
		expect((await readSidecar(dir, "track:x"))?.preview).toEqual(preview);
	});

	it.each([
		["a preview url on a foreign host", { url: "https://evil.example/p.m4a" }],
		["a plaintext preview url", { url: "http://audio-ssl.itunes.apple.com/p.m4a" }],
		["a javascript: preview url", { url: "javascript:alert(1)//.itunes.apple.com" }],
		["an Apple page on a foreign host", { apple_url: "https://evil.example/album/x" }],
		["an Apple page that is not https", { apple_url: "http://music.apple.com/us/album/x/1" }],
		["a blank track name", { track_name: "  " }],
		["a missing track name", { track_name: undefined }],
		["a numeric url", { url: 42 }],
		["an unknown pick", { pick: "random" }],
	])("reads %s as absent", async (_label, patch) => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:x", { ...links, preview: { ...hit(), ...patch } });
		expect(await readSidecar(dir, "track:x")).not.toHaveProperty("preview");
	});
});

describe("resolveStreamingLinks: previews", () => {
	it("track: previews the song candidate kept for the Apple link, with one iTunes search", async () => {
		const dir = await freshDir();
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(trackInput(dir), deps);
		expect(out.apple).toBe(APPLE_SONG);
		expect(out.preview).toMatchObject({
			url: PREVIEW_URL,
			apple_url: out.apple,
			track_name: "Windowlicker",
			source: "itunes",
			pick: "song",
		});
		expect(calls.search).toHaveLength(1);
		expect(calls.lookup).toEqual([]);
		expect((await onDisk(dir, "track:windowlicker")).preview).toEqual(out.preview);
	});

	it("track: a song candidate without a previewUrl is a preview miss, and no url is invented", async () => {
		const dir = await freshDir();
		const { previewUrl: _dropped, ...noPreview } = songCandidate;
		const { deps } = fakeDeps({ search: () => [noPreview] });
		const out = await resolveStreamingLinks(trackInput(dir), deps);
		expect(out.apple).toBe(APPLE_SONG);
		expect(out.preview?.url).toBeNull();
		expect(JSON.stringify(await onDisk(dir, "track:windowlicker"))).not.toContain("m4a");
	});

	it("track: a preview url that is not on an allowed host never reaches the sidecar", async () => {
		const dir = await freshDir();
		const { deps } = fakeDeps({
			search: () => [{ ...songCandidate, previewUrl: "https://evil.example/p.m4a" }],
		});
		const out = await resolveStreamingLinks(trackInput(dir), deps);
		expect(out.preview?.url).toBeNull();
		expect(JSON.stringify(await onDisk(dir, "track:windowlicker"))).not.toContain("evil.example");
	});

	describe("project", () => {
		const songs = [albumSong(1, "Intro"), albumSong(2, "Nannou")];

		it("picks the notable track, looking the album up once", async () => {
			const dir = await freshDir();
			const { deps, calls } = fakeDeps({ search: () => [albumCandidate], songs: () => songs });
			const out = await resolveStreamingLinks(projectInput(dir, { notableTrackTitles: ["Nannou"] }), deps);
			expect(calls.lookup).toEqual([42]);
			expect(out.apple).toBe(APPLE_ALBUM);
			expect(out.preview).toMatchObject({
				url: songs[1]?.previewUrl,
				apple_url: songs[1]?.url,
				track_name: "Nannou",
				source: "itunes",
				pick: "notable",
			});
		});

		it.each([
			["empty", []],
			["absent", undefined],
		])("falls back to track 1 when the notable titles are %s", async (_label, titles) => {
			const dir = await freshDir();
			const { deps } = fakeDeps({ search: () => [albumCandidate], songs: () => songs });
			const out = await resolveStreamingLinks(
				projectInput(dir, titles === undefined ? {} : { notableTrackTitles: titles }),
				deps,
			);
			expect(out.preview).toMatchObject({
				track_name: "Intro",
				pick: "first_track",
				url: songs[0]?.previewUrl,
			});
		});

		it("falls back to track 1 when iTunes suffixes the title: decided, not softened here", async () => {
			const dir = await freshDir();
			const { deps } = fakeDeps({
				search: () => [albumCandidate],
				songs: () => [albumSong(1, "Intro"), albumSong(2, "Nannou (Remastered 2019)")],
			});
			const out = await resolveStreamingLinks(projectInput(dir, { notableTrackTitles: ["Nannou"] }), deps);
			expect(out.preview).toMatchObject({ track_name: "Intro", pick: "first_track" });
		});

		it("is a miss when the album has no song with a preview", async () => {
			const dir = await freshDir();
			const { deps, calls } = fakeDeps({ search: () => [albumCandidate], songs: () => [] });
			const out = await resolveStreamingLinks(projectInput(dir), deps);
			expect(calls.lookup).toEqual([42]);
			expect(out.apple).toBe(APPLE_ALBUM);
			expect(out.preview).toEqual({ url: null, resolved_at: expect.any(String) });
		});

		it("is a miss without any lookup when no album candidate matches", async () => {
			const dir = await freshDir();
			const { deps, calls } = fakeDeps({ search: () => [] });
			const out = await resolveStreamingLinks(projectInput(dir), deps);
			expect(calls.lookup).toEqual([]);
			expect(out.apple).toBeNull();
			expect(out.preview?.url).toBeNull();
		});

		it("is a miss without any lookup when the album candidate has no collection id", async () => {
			const dir = await freshDir();
			const { collectionId: _dropped, ...noCollection } = albumCandidate;
			const { deps, calls } = fakeDeps({ search: () => [noCollection], songs: () => songs });
			const out = await resolveStreamingLinks(projectInput(dir), deps);
			expect(calls.lookup).toEqual([]);
			expect(out.preview?.url).toBeNull();
		});
	});

	describe("artist", () => {
		const credited = (artistName: string, previewUrl?: string): AppleCandidate => ({
			url: `https://music.apple.com/us/album/x/1?i=${artistName.length}`,
			id: artistName.length,
			title: `Song by ${artistName}`,
			artistName,
			...(previewUrl ? { previewUrl } : {}),
		});
		const songsOnly =
			(songs: AppleCandidate[]) =>
			(entity: AppleEntity): AppleCandidate[] =>
				entity === "song" ? songs : [];

		it("takes the first song credited exactly to the artist, skipping features and Various Artists", async () => {
			const dir = await freshDir();
			const { deps, calls } = fakeDeps({
				search: songsOnly([
					credited("Aphex Twin & X", PREVIEW_URL),
					credited("Various Artists", PREVIEW_URL),
					credited("aphex twin", PREVIEW_URL),
				]),
			});
			const out = await resolveStreamingLinks(artistInput(dir), deps);
			expect(out.preview).toMatchObject({
				pick: "artist_top",
				track_name: "Song by aphex twin",
				source: "itunes",
			});
			// The query is the artist's name alone.
			expect(calls.search.filter((c) => c.entity === "song")).toEqual([
				{ entity: "song", term: "Aphex Twin" },
			]);
		});

		it("skips an exactly credited song that has no preview", async () => {
			const dir = await freshDir();
			const { deps } = fakeDeps({
				search: songsOnly([credited("Aphex Twin"), credited("Aphex Twin", PREVIEW_URL)]),
			});
			const out = await resolveStreamingLinks(artistInput(dir), deps);
			expect(out.preview).toMatchObject({ pick: "artist_top", url: PREVIEW_URL });
		});

		it("is a miss when no song is credited exactly to the artist", async () => {
			const dir = await freshDir();
			const { deps } = fakeDeps({
				search: songsOnly([
					credited("Aphex Twin & X", PREVIEW_URL),
					credited("Various Artists", PREVIEW_URL),
				]),
			});
			const out = await resolveStreamingLinks(artistInput(dir), deps);
			expect(out.preview?.url).toBeNull();
		});
	});

	it("genre and label: no preview, no call, no sidecar", async () => {
		const dir = await freshDir();
		for (const type of ["genre", "label"] as const) {
			const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
			const out = await resolveStreamingLinks(
				{ slug: `${type}:x`, type, name: "X", cacheDir: dir, previews: true },
				deps,
			);
			expect(out).not.toHaveProperty("preview");
			expect(calls).toEqual({ search: [], lookup: [], mbFind: [], mbFetch: [] });
			expect(await readSidecar(dir, `${type}:x`)).toBeNull();
		}
	});
});

describe.each(NOT_OPTED_IN)("resolveStreamingLinks: previews are opt-in (%s)", (_label, notOptedIn) => {
	it("resolves the links as before and never touches the preview", async () => {
		const dir = await freshDir();
		const { deps, calls } = fakeDeps({
			search: () => [albumCandidate],
			songs: () => [albumSong(1, "Intro")],
		});
		const out = await resolveStreamingLinks(notOptedIn(projectInput(dir)), deps);
		expect(out.apple).toBe(APPLE_ALBUM);
		expect(calls.lookup).toEqual([]);
		expect(out).not.toHaveProperty("preview");
		expect(await onDisk(dir, "project:drukqs")).not.toHaveProperty("preview");
	});

	it("makes no song search for an artist", async () => {
		const dir = await freshDir();
		const { deps, calls } = fakeDeps({});
		await resolveStreamingLinks(notOptedIn(artistInput(dir)), deps);
		expect(calls.search.some((c) => c.entity === "song")).toBe(false);
	});

	it("does not resolve the preview of a sidecar that lacks one, and does not rewrite it", async () => {
		const dir = await freshDir();
		const links = {
			spotify: null,
			apple: APPLE_SONG,
			sources: { apple: "itunes" },
			resolvedAt: "2026-11-01T00:00:00.000Z",
		};
		const file = await seedSidecar(dir, "track:windowlicker", links);
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(notOptedIn(trackInput(dir)), deps);
		expect(out).not.toHaveProperty("preview");
		expect(calls.search).toEqual([]);
		expect(JSON.parse(await readFile(file, "utf8"))).toEqual(links);
	});

	it("does not return a stored preview, and leaves it on disk", async () => {
		const dir = await freshDir();
		const stored = {
			spotify: null,
			apple: APPLE_SONG,
			sources: { apple: "itunes" },
			resolvedAt: "2026-11-01T00:00:00.000Z",
			preview: hit(),
		};
		const file = await seedSidecar(dir, "track:windowlicker", stored);
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(notOptedIn(trackInput(dir)), deps);
		// What the web route would spread into its public JSON.
		expect(out).not.toHaveProperty("preview");
		expect(JSON.stringify(out)).not.toContain("m4a");
		expect(out).toMatchObject({ apple: APPLE_SONG, resolvedAt: stored.resolvedAt });
		expect(calls.search).toEqual([]);
		expect(JSON.parse(await readFile(file, "utf8"))).toEqual(stored);
	});

	it("does not return a stored preview when the links are re-resolved or forced, and keeps it on disk", async () => {
		const dir = await freshDir();
		const preview = hit();
		// A links miss older than the TTL: the links get re-resolved, the stored preview must survive.
		await seedSidecar(dir, "track:windowlicker", {
			spotify: null,
			apple: null,
			sources: {},
			resolvedAt: new Date(Date.now() - 30 * DAY_MS).toISOString(),
			preview,
		});
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(notOptedIn(trackInput(dir)), deps);
		expect(calls.search).toHaveLength(1);
		expect(out.apple).toBe(APPLE_SONG);
		expect(out).not.toHaveProperty("preview");
		expect((await onDisk(dir, "track:windowlicker")).preview).toEqual(preview);
		// Same with force.
		const forced = await resolveStreamingLinks(notOptedIn(trackInput(dir, { force: true })), deps);
		expect(forced).not.toHaveProperty("preview");
		expect((await onDisk(dir, "track:windowlicker")).preview).toEqual(preview);
	});
});

describe("resolveStreamingLinks: an opted-in caller reads what another one stored", () => {
	it("returns the preview stored in the shared sidecar without resolving it again", async () => {
		const dir = await freshDir();
		const stored = hit();
		await seedSidecar(dir, "track:windowlicker", {
			spotify: null,
			apple: APPLE_SONG,
			sources: { apple: "itunes" },
			resolvedAt: "2026-11-01T00:00:00.000Z",
			preview: stored,
		});
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(trackInput(dir), deps);
		expect(out.preview).toEqual(stored);
		expect(calls.search).toEqual([]);
	});
});

describe("resolveStreamingLinks: network calls without previews are those of main", () => {
	// What `main` did for a node with no sidecar, counted at the real boundary: the iTunes requests. The real
	// searchAppleEntities and lookupAlbumSongs run against a stubbed fetch; only MusicBrainz is faked, since it
	// is paced at one request per second and is not what changed.
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	async function fetchedUrls(input: ResolveLinksInput): Promise<string[]> {
		const urls: string[] = [];
		// An album is found, so an opted-in project would go on to /lookup: that is what these tests must not see.
		const album = {
			collectionViewUrl: APPLE_ALBUM,
			collectionId: 42,
			collectionName: "Drukqs",
			artistName: "Aphex Twin",
		};
		vi.stubGlobal("fetch", async (url: string) => {
			urls.push(String(url));
			const results = url.includes("entity=album") ? [album] : [];
			return { ok: true, json: async () => ({ results }) };
		});
		await resolveStreamingLinks(input, {
			findArtistMbidByName: async () => null,
			fetchArtistStreamingLinksMb: async () => ({ spotify: null, apple: null }),
		});
		return urls;
	}
	const entityOf = (url: string): string | null => new URL(url).searchParams.get("entity");

	it.each(NOT_OPTED_IN)("track: one song search and nothing else (%s)", async (_label, notOptedIn) => {
		const urls = await fetchedUrls(notOptedIn(trackInput(await freshDir())));
		expect(urls.map(entityOf)).toEqual(["song"]);
	});

	it.each(NOT_OPTED_IN)("project: one album search, no lookup (%s)", async (_label, notOptedIn) => {
		const urls = await fetchedUrls(notOptedIn(projectInput(await freshDir())));
		expect(urls.map(entityOf)).toEqual(["album"]);
		expect(urls.some((u) => u.includes("/lookup"))).toBe(false);
	});

	it.each(NOT_OPTED_IN)("artist: one musicArtist search, no song search (%s)", async (_label, notOptedIn) => {
		const urls = await fetchedUrls(notOptedIn(artistInput(await freshDir())));
		expect(urls.map(entityOf)).toEqual(["musicArtist"]);
	});

	it.each(NOT_OPTED_IN)("a cached sidecar costs no request at all (%s)", async (_label, notOptedIn) => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:windowlicker", {
			spotify: null,
			apple: APPLE_SONG,
			sources: { apple: "itunes" },
			resolvedAt: "2026-11-01T00:00:00.000Z",
		});
		expect(await fetchedUrls(notOptedIn(trackInput(dir)))).toEqual([]);
	});

	it("opted in, a project adds exactly the lookup of its album", async () => {
		const urls = await fetchedUrls(projectInput(await freshDir()));
		expect(urls.map(entityOf)).toEqual(["album", "song"]);
		expect(urls[1]).toContain("/lookup?id=42");
	});

	it("opted in, a track still costs the one song search, and a stored miss is not retried within the TTL", async () => {
		const dir = await freshDir();
		expect((await fetchedUrls(trackInput(dir))).map(entityOf)).toEqual(["song"]);
		// The first call stored a preview miss: a second opted-in read is free.
		expect(await fetchedUrls(trackInput(dir))).toEqual([]);
	});
});

describe("resolveStreamingLinks: lazy completion of an existing sidecar", () => {
	const oldLinks = {
		spotify: "https://open.spotify.com/artist/0uCCBpmg6MrPb1KY2msceF",
		apple: APPLE_SONG,
		sources: { spotify: "musicbrainz", apple: "itunes" },
		resolvedAt: "2026-11-01T00:00:00.000Z",
	};

	it("track: resolves the preview only and rewrites the file with the same links", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:windowlicker", oldLinks);
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(trackInput(dir), deps);
		expect(out).toMatchObject({
			spotify: oldLinks.spotify,
			apple: oldLinks.apple,
			resolvedAt: oldLinks.resolvedAt,
		});
		expect(out.preview).toMatchObject({ pick: "song", url: PREVIEW_URL });
		expect(calls.mbFind).toEqual([]);
		expect(await onDisk(dir, "track:windowlicker")).toEqual({ ...oldLinks, preview: out.preview });
	});

	it("project: only the album search needed for the collection id, then the lookup", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "project:drukqs", { ...oldLinks, apple: APPLE_ALBUM });
		const { deps, calls } = fakeDeps({
			search: () => [albumCandidate],
			songs: () => [albumSong(1, "Intro")],
		});
		const out = await resolveStreamingLinks(projectInput(dir), deps);
		expect(calls.search).toEqual([{ entity: "album", term: "Drukqs Aphex Twin" }]);
		expect(calls.lookup).toEqual([42]);
		expect(out.apple).toBe(APPLE_ALBUM);
		expect(out.preview).toMatchObject({ pick: "first_track" });
	});

	it("artist: no musicArtist or MusicBrainz call, the links are left alone", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "artist:aphex-twin", oldLinks);
		const { deps, calls } = fakeDeps({
			search: (entity) =>
				entity === "song"
					? [{ url: APPLE_SONG, id: 1, title: "Xtal", artistName: "Aphex Twin", previewUrl: PREVIEW_URL }]
					: [],
		});
		const out = await resolveStreamingLinks(artistInput(dir), deps);
		expect(calls.search.map((c) => c.entity)).toEqual(["song"]);
		expect(calls.mbFind).toEqual([]);
		expect(out).toMatchObject({ spotify: oldLinks.spotify, apple: oldLinks.apple });
		expect(out.preview).toMatchObject({ pick: "artist_top" });
	});

	it("does nothing when the sidecar holds a hit", async () => {
		const dir = await freshDir();
		const old = hit({ resolved_at: "2025-01-01T00:00:00.000Z" });
		await seedSidecar(dir, "track:windowlicker", { ...oldLinks, preview: old });
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(trackInput(dir), deps);
		expect(calls.search).toEqual([]);
		expect(out.preview).toEqual(old);
	});

	it("does nothing when the sidecar holds a recent preview miss", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:windowlicker", {
			...oldLinks,
			preview: { url: null, resolved_at: new Date(Date.now() - DAY_MS).toISOString() },
		});
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		await resolveStreamingLinks(trackInput(dir), deps);
		expect(calls.search).toEqual([]);
	});

	it("retries a preview miss older than the TTL and leaves the links alone", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:windowlicker", {
			...oldLinks,
			preview: { url: null, resolved_at: new Date(Date.now() - 8 * DAY_MS).toISOString() },
		});
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(trackInput(dir), deps);
		expect(calls.search).toHaveLength(1);
		expect(out.preview).toMatchObject({ pick: "song" });
		expect(out.resolvedAt).toBe(oldLinks.resolvedAt);
		expect(out.spotify).toBe(oldLinks.spotify);
	});

	it("a failed retry of the preview does not downgrade the links", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:windowlicker", {
			...oldLinks,
			preview: { url: null, resolved_at: new Date(Date.now() - 8 * DAY_MS).toISOString() },
		});
		const { deps } = fakeDeps({ search: () => [] });
		const out = await resolveStreamingLinks(trackInput(dir), deps);
		expect(out.apple).toBe(oldLinks.apple);
		expect(out.spotify).toBe(oldLinks.spotify);
		expect(out.preview?.url).toBeNull();
	});
});

describe("resolveStreamingLinks: a hit is not replaced by a failed re-resolution", () => {
	// iTunes answers [] to a 429 or a timeout, which looks like "nothing found": a force that hit it used to
	// overwrite a playable excerpt with a 7-day miss (found in self-review, TRA-851).
	it("force with iTunes answering nothing keeps the stored hit", async () => {
		const dir = await freshDir();
		const stored = hit({ resolved_at: "2026-11-01T00:00:00.000Z" });
		await seedSidecar(dir, "track:windowlicker", {
			spotify: null,
			apple: APPLE_SONG,
			sources: { apple: "itunes" },
			resolvedAt: "2026-11-01T00:00:00.000Z",
			preview: stored,
		});
		const { deps } = fakeDeps({ search: () => [] });
		const out = await resolveStreamingLinks(trackInput(dir, { force: true }), deps);
		expect(out.preview).toEqual(stored);
		expect((await onDisk(dir, "track:windowlicker")).preview).toEqual(stored);
	});

	it("force that finds a new hit replaces the stored one", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:windowlicker", {
			spotify: null,
			apple: APPLE_SONG,
			sources: { apple: "itunes" },
			resolvedAt: "2026-11-01T00:00:00.000Z",
			preview: hit({ track_name: "Old", resolved_at: "2026-11-01T00:00:00.000Z" }),
		});
		const { deps } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(trackInput(dir, { force: true }), deps);
		expect(out.preview).toMatchObject({ track_name: "Windowlicker" });
	});
});

describe("resolveStreamingLinks: force", () => {
	it("re-resolves the links and the preview", async () => {
		const dir = await freshDir();
		await seedSidecar(dir, "track:windowlicker", {
			spotify: null,
			apple: "https://music.apple.com/us/album/old/1?i=2",
			sources: { apple: "itunes" },
			resolvedAt: "2026-11-01T00:00:00.000Z",
			preview: hit({ track_name: "Old", resolved_at: "2026-11-01T00:00:00.000Z" }),
		});
		const { deps, calls } = fakeDeps({ search: () => [songCandidate] });
		const out = await resolveStreamingLinks(trackInput(dir, { force: true }), deps);
		expect(calls.search).toHaveLength(1);
		expect(out.apple).toBe(APPLE_SONG);
		expect(out.preview).toMatchObject({ track_name: "Windowlicker" });
		expect((await onDisk(dir, "track:windowlicker")).preview).toMatchObject({ track_name: "Windowlicker" });
	});
});
