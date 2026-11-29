/**
 * Resolve a node to its Spotify / Apple Music pages.
 *
 * There is no external identifier anywhere in the graph — no MBID, no ISRC, no
 * stored service id on any of the ~1400 cached nodes — so every link is resolved
 * by text search against the node's name plus its first credited artist, and the
 * result is cached in a sidecar (same approach as the YouTube resolver: keeps the
 * NodePayload schema and its Zod gate untouched).
 *
 * Where each link comes from, and why:
 *
 *   artist  → Spotify: MusicBrainz url-rels (the only credential-free source of an
 *             exact Spotify entity URL; ~75% coverage on this cache).
 *             Apple:   iTunes Search (musicArtist), which is more reliable here
 *             than MB's apple rel (~33%).
 *   project → Apple:   iTunes Search (album). Spotify: search link.
 *   track   → Apple:   iTunes Search (song).  Spotify: search link.
 *   genre / label → nothing; they have no streaming counterpart.
 *
 * Spotify on albums/tracks would need the Spotify Web API (client credentials).
 * Until those exist, `spotify` is left null for those types and the UI falls back
 * to a prefilled search URL it builds itself — see spotifySearchUrl below.
 *
 * Misses are cached too. Without a negative entry every page view of an
 * unmatchable node (small labels, white labels, dub plates) re-hits both APIs
 * forever — the failure mode the JIT image path already has today.
 *
 * The same sidecar also holds `preview`, the 30-second excerpt the iOS player plays (plan
 * player-audio-preview, D2/D3, TRA-851). It comes from iTunes only, and from a different place per type:
 *
 *   track   → the `previewUrl` of the same song candidate that gave the Apple link (pick "song").
 *   project → /lookup of the album candidate's `collectionId`, then `pickAlbumSong` with the notable titles
 *             the caller read from the graph: a notable track, else track 1 of disc 1 (pick "notable" |
 *             "first_track"). Needs the `album` search even when the links are already cached, for the id.
 *   artist  → a `song` search on the artist's name alone: the first result credited EXACTLY to the artist
 *             with a preview (pick "artist_top"). No MusicBrainz or musicArtist call is involved.
 *   genre / label → nothing, no call.
 *
 * A preview miss is not a links miss: `isStaleMiss` only looks at `spotify`/`apple`, and a miss of either
 * kind is retried after MISS_TTL_MS. Sidecars written before previews existed have no `preview` key and are
 * completed on the next read, resolving the preview only.
 *
 * Previews are opt-in (`previews: true`, default false), so the module can ship before the endpoint that serves
 * them (TRA-852): without the flag nothing preview-related is fetched, the key in the sidecar is neither written
 * nor modified, and it is stripped from the returned value, so a caller that spreads the result (the web route)
 * cannot leak it. The sidecar is shared between callers: a preview stored by an opted-in caller stays on disk
 * for the next one.
 */
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pickAlbumSong } from "./album-preview.js";
import {
	type AppleCandidate,
	type AppleEntity,
	canonicalName,
	isAllowedPreviewUrl,
	isVariousArtists,
	lookupAlbumSongs,
	searchAppleEntities,
} from "./itunes.js";
import { logger } from "./logger.js";
import { fetchArtistStreamingLinksMb, findArtistMbidByName } from "./musicbrainz.js";
import { nameMatchScore } from "./text-match.js";
import type { NodeType } from "./types.js";

const log = logger.child({ module: "streaming-links" });

/** Node types that have a streaming counterpart worth linking. */
export const LINKABLE_TYPES: ReadonlySet<string> = new Set(["artist", "project", "track"]);

/** Node types that can carry a `preview`: the same ones. */
export const PREVIEWABLE_TYPES: ReadonlySet<string> = new Set(LINKABLE_TYPES);

/** Re-resolve a miss after a week, so a transient upstream outage self-heals. */
const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const SERVICE_HOSTS = { spotify: "open.spotify.com", apple: "music.apple.com" } as const;

/**
 * Accept a URL only if it is https and served by the expected service host.
 *
 * MusicBrainz relations are third-party, user-editable data: anyone can attach
 * a url-rel to an artist. A substring host test (`u.includes("open.spotify.com")`)
 * happily passes `https://evil.example/?ref=open.spotify.com` and even
 * `javascript:alert(1)//open.spotify.com`, and the client assigns the result
 * straight to an <a href>. Parse it and compare the hostname exactly.
 */
export function safeServiceUrl(
	raw: string | null | undefined,
	service: keyof typeof SERVICE_HOSTS,
): string | null {
	if (!raw) return null;
	try {
		const u = new URL(raw);
		if (u.protocol !== "https:") return null;
		return u.hostname === SERVICE_HOSTS[service] ? u.toString() : null;
	} catch {
		return null;
	}
}

/**
 * A 30-second excerpt and the Apple Music page the licence asks to link to. The snake_case keys `url`,
 * `apple_url` and `track_name` are the ones the iOS app decodes (`PreviewLink` in APIModels.swift, TRA-848):
 * the endpoint (TRA-852) can serve those three straight from here. `source`, `pick` and `resolved_at` are for
 * audit and TTL and are never served.
 */
export interface PreviewLink {
	/** Accepted by isAllowedPreviewUrl at resolution time; re-checked on every way out. */
	url: string;
	/** music.apple.com page of the previewed song. */
	apple_url: string;
	track_name: string;
	source: "itunes";
	/** Which rule picked it: the song itself, a notable track of the album, the first-track fallback (Q2b), or iTunes' top song of the artist. */
	pick: PreviewPick;
	resolved_at: string;
}

export type PreviewPick = "song" | "notable" | "first_track" | "artist_top";
const PREVIEW_PICKS: ReadonlySet<string> = new Set<PreviewPick>([
	"song",
	"notable",
	"first_track",
	"artist_top",
]);

export interface PreviewMiss {
	url: null;
	resolved_at: string;
}

export interface StreamingLinks {
	spotify: string | null;
	apple: string | null;
	/** Which resolver produced each link — useful when auditing a bad match. */
	sources: { spotify?: string; apple?: string };
	resolvedAt: string;
	/** Absent: never attempted (sidecar written before previews existed), or the caller did not pass `previews: true`. */
	preview?: PreviewLink | PreviewMiss;
}

/**
 * Both halves of the slug are sanitized, not just the body: the type prefix also
 * lands in the filename, and an unsanitized `"../../etc/passwd:x"` would resolve
 * outside the cache directory. The HTTP route happens to gate this behind a
 * cache lookup that 404s first, but a path builder should not depend on its
 * callers for that.
 */
export function sidecarPath(cacheDir: string, slug: string): string {
	const safe = (s: string): string => s.replace(/[^a-z0-9_-]/gi, "_");
	const [type, ...rest] = slug.split(":");
	const body = safe(rest.join(":") || type || "");
	return join(cacheDir, "links", `${safe(type ?? "")}-${body}.json`);
}

/**
 * Prefilled search URLs. These always work — no lookup, no coverage gap — and are
 * what the UI shows when we have no exact entity link. Spotify's /search/<q> route
 * opens the native app on mobile/desktop when it is installed.
 */
export function spotifySearchUrl(name: string, artistName?: string): string {
	const q = [artistName, name].filter(Boolean).join(" ");
	return `https://open.spotify.com/search/${encodeURIComponent(q)}`;
}

export function appleSearchUrl(name: string, artistName?: string): string {
	const q = [artistName, name].filter(Boolean).join(" ");
	return `https://music.apple.com/search?term=${encodeURIComponent(q)}`;
}

/**
 * Best Apple Music candidate for this entity, or null when nothing matches confidently. The whole candidate
 * is returned, not just its page: a preview needs its `previewUrl`, `collectionId` and `title`.
 */
async function resolveApple(
	entity: AppleEntity,
	name: string,
	artistName: string | undefined,
	search: StreamingLinksDeps["searchAppleEntities"],
): Promise<AppleCandidate | null> {
	const term = [name, artistName].filter(Boolean).join(" ");
	const candidates = await search(entity, term);
	let best: { candidate: AppleCandidate; score: number } | null = null;
	for (const c of candidates) {
		// For musicArtist the candidate title IS the artist name, so there is no
		// separate artist to cross-check — compare the name against itself only.
		const score =
			entity === "musicArtist"
				? nameMatchScore(c.title, name, undefined)
				: nameMatchScore(`${c.title} ${c.artistName ?? ""}`, name, artistName);
		if (score === null) continue;
		if (!best || score > best.score) best = { candidate: c, score };
	}
	return best?.candidate ?? null;
}

export interface ResolveLinksInput {
	slug: string;
	type: NodeType;
	name: string;
	/** First credited artist, when the node has one (projects and tracks). */
	artistName?: string;
	cacheDir: string;
	/** Bypass and overwrite an existing sidecar. */
	force?: boolean;
	/** Projects only: `notableTrackTitles(project, artist)` from album-preview.ts, computed by the caller (TRA-852). */
	notableTrackTitles?: string[];
	/**
	 * Opt-in, default false. Only `true` resolves a preview, writes one to the sidecar and returns it. Otherwise
	 * no preview-related network call is made, the stored `preview` is neither modified nor returned, and the
	 * links resolve exactly as before previews existed. TRA-852 passes `true`, under its kill switch, together
	 * with `notableTrackTitles`.
	 */
	previews?: boolean;
}

/** The external frontiers of this module, injectable so tests never reach the network. */
export interface StreamingLinksDeps {
	searchAppleEntities: typeof searchAppleEntities;
	lookupAlbumSongs: typeof lookupAlbumSongs;
	findArtistMbidByName: typeof findArtistMbidByName;
	fetchArtistStreamingLinksMb: typeof fetchArtistStreamingLinksMb;
}

const DEFAULT_DEPS: StreamingLinksDeps = {
	searchAppleEntities,
	lookupAlbumSongs,
	findArtistMbidByName,
	fetchArtistStreamingLinksMb,
};

/**
 * true when `preview` is absent, or a miss older than MISS_TTL_MS (an unreadable timestamp counts as old).
 * A hit never expires: like a page URL, a resolved excerpt is stable.
 */
export function needsPreviewResolution(cached: StreamingLinks, now: number = Date.now()): boolean {
	const preview = cached.preview;
	if (!preview) return true;
	if (preview.url !== null) return false;
	const at = Date.parse(preview.resolved_at);
	if (Number.isNaN(at)) return true;
	return now - at > MISS_TTL_MS;
}

export async function resolveStreamingLinks(
	input: ResolveLinksInput,
	deps?: Partial<StreamingLinksDeps>,
): Promise<StreamingLinks> {
	if (!LINKABLE_TYPES.has(input.type)) {
		return { spotify: null, apple: null, sources: {}, resolvedAt: new Date().toISOString() };
	}
	const d: StreamingLinksDeps = { ...DEFAULT_DEPS, ...deps };
	// Opt-in: only `previews: true` resolves or returns a preview. Anything else behaves as before previews
	// existed, so a caller that does not know about them (the web route, the mobile route before TRA-852)
	// neither pays for the iTunes calls nor receives the key.
	const previewsOn = input.previews === true;
	const out = (links: StreamingLinks): StreamingLinks => (previewsOn ? links : withoutPreview(links));
	// Read even under `force`: without `previews: true` the preview an existing sidecar holds must survive.
	const existing = await readSidecar(input.cacheDir, input.slug);
	const linksFresh = !input.force && existing !== null && !isStaleMiss(existing);
	const mustResolvePreview =
		previewsOn &&
		PREVIEWABLE_TYPES.has(input.type) &&
		(input.force === true || existing === null || needsPreviewResolution(existing));
	if (existing && linksFresh && !mustResolvePreview) return out(existing);

	let links: StreamingLinks;
	let appleCandidate: AppleCandidate | null = null;
	if (existing && linksFresh) {
		// Lazy completion of a sidecar written before previews: the links are kept as they are, only the
		// preview is resolved. A track or a project still needs its Apple candidate for that (previewUrl,
		// collectionId), hence one `song` / `album` search; an artist needs none of the link calls.
		links = { ...existing };
		if (input.type !== "artist") {
			appleCandidate = await resolveApple(
				appleEntityFor(input.type),
				input.name,
				input.artistName,
				d.searchAppleEntities,
			);
		}
	} else {
		({ links, appleCandidate } = await resolveLinks(input, d));
	}

	if (mustResolvePreview) {
		const resolved = await resolvePreview(input, appleCandidate, d);
		// searchAppleEntities and lookupAlbumSongs answer [] to a 429 or a timeout, which reads as "nothing
		// found": a failed re-resolution (force) must not overwrite a playable excerpt with a 7-day miss.
		const stored = existing?.preview;
		links.preview = resolved ?? (stored?.url ? stored : { url: null, resolved_at: new Date().toISOString() });
	} else if (existing?.preview) {
		// Previews off, or a hit that does not expire: the links were re-resolved, the stored preview stays on disk.
		links.preview = existing.preview;
	}

	await writeSidecar(input.cacheDir, input.slug, links).catch((e: unknown) => {
		log.warn("sidecar write failed", { slug: input.slug, error: e instanceof Error ? e.message : String(e) });
	});
	return out(links);
}

/** The same links without `preview`: what a caller that did not opt in gets, whatever the sidecar holds. */
function withoutPreview(links: StreamingLinks): StreamingLinks {
	const { preview: _preview, ...rest } = links;
	return rest;
}

function appleEntityFor(type: NodeType): AppleEntity {
	return type === "artist" ? "musicArtist" : type === "project" ? "album" : "song";
}

/** Resolve `spotify` / `apple` from scratch. The `album` / `song` candidate is returned for the preview. */
async function resolveLinks(
	input: ResolveLinksInput,
	d: StreamingLinksDeps,
): Promise<{ links: StreamingLinks; appleCandidate: AppleCandidate | null }> {
	const links: StreamingLinks = {
		spotify: null,
		apple: null,
		sources: {},
		resolvedAt: new Date().toISOString(),
	};
	let appleCandidate: AppleCandidate | null = null;

	if (input.type === "artist") {
		const mbid = await d.findArtistMbidByName(input.name);
		if (mbid) {
			const mb = await d.fetchArtistStreamingLinksMb(mbid);
			const spotify = safeServiceUrl(mb.spotify, "spotify");
			const apple = safeServiceUrl(mb.apple, "apple");
			if (spotify) {
				links.spotify = spotify;
				links.sources.spotify = "musicbrainz";
			}
			if (apple) {
				links.apple = apple;
				links.sources.apple = "musicbrainz";
			}
		}
		if (!links.apple) {
			const found = await resolveApple("musicArtist", input.name, undefined, d.searchAppleEntities);
			if (found) {
				links.apple = found.url;
				links.sources.apple = "itunes";
			}
		}
	} else {
		appleCandidate = await resolveApple(
			appleEntityFor(input.type),
			input.name,
			input.artistName,
			d.searchAppleEntities,
		);
		if (appleCandidate) {
			links.apple = appleCandidate.url;
			links.sources.apple = "itunes";
		}
	}
	return { links, appleCandidate };
}

/** A hit only when the excerpt host and the Apple page both pass their allowlists; otherwise null. */
function toPreviewLink(
	url: string,
	appleUrl: string,
	trackName: string,
	pick: PreviewPick,
	resolvedAt: string,
): PreviewLink | null {
	const apple = safeServiceUrl(appleUrl, "apple");
	if (!isAllowedPreviewUrl(url) || !apple || trackName.trim() === "") return null;
	return { url, apple_url: apple, track_name: trackName, source: "itunes", pick, resolved_at: resolvedAt };
}

/**
 * The excerpt of a node, from iTunes only (plan player-audio-preview, D3). track: the `previewUrl` of the song
 * candidate kept for `apple` ("song"). project: `pickAlbumSong` over the songs of the album candidate's
 * `collectionId`, with the notable titles the caller supplied ("notable" | "first_track"). artist: the first
 * `song` result credited exactly to the artist, never to Various Artists, with a preview ("artist_top").
 * null is a miss: nothing found, or nothing that passes the allowlists.
 */
export async function resolvePreview(
	input: ResolveLinksInput,
	appleCandidate: AppleCandidate | null,
	deps: StreamingLinksDeps,
): Promise<PreviewLink | null> {
	const resolvedAt = new Date().toISOString();
	if (input.type === "track") {
		if (!appleCandidate?.previewUrl) return null;
		return toPreviewLink(
			appleCandidate.previewUrl,
			appleCandidate.url,
			appleCandidate.title,
			"song",
			resolvedAt,
		);
	}
	if (input.type === "project") {
		const collectionId = appleCandidate?.collectionId;
		if (collectionId === undefined) return null;
		const songs = await deps.lookupAlbumSongs(collectionId);
		if (songs.length === 0) {
			// Audit only: an album we found but whose lookup gave nothing (HTTP error, no preview, or a catalogue gap).
			log.warn("album lookup returned no song with a preview", { slug: input.slug, collectionId });
			return null;
		}
		const picked = pickAlbumSong(songs, input.notableTrackTitles ?? []);
		if (!picked) return null;
		const { song, pick } = picked;
		return toPreviewLink(song.previewUrl, song.url, song.trackName, pick, resolvedAt);
	}
	if (input.type === "artist") {
		const wanted = canonicalName(input.name);
		if (wanted === "") return null;
		for (const c of await deps.searchAppleEntities("song", input.name)) {
			if (!c.previewUrl || !c.artistName) continue;
			if (isVariousArtists(c.artistName) || canonicalName(c.artistName) !== wanted) continue;
			const link = toPreviewLink(c.previewUrl, c.url, c.title, "artist_top", resolvedAt);
			if (link) return link;
		}
	}
	return null;
}

/**
 * A cached miss older than MISS_TTL_MS is treated as absent so it gets retried.
 *
 * Neither upstream distinguishes "no such record" from "we were rate-limited or
 * timed out" — searchAppleEntities returns [] for both, mbFetch returns null for
 * both — so without an expiry a single iTunes 429 or MusicBrainz 503 would pin a
 * node to "no links" permanently. Hits never expire: a resolved page URL is stable.
 */
function isStaleMiss(cached: StreamingLinks): boolean {
	if (cached.spotify || cached.apple) return false;
	const at = Date.parse(cached.resolvedAt);
	if (Number.isNaN(at)) return true;
	return Date.now() - at > MISS_TTL_MS;
}

export async function readSidecar(cacheDir: string, slug: string): Promise<StreamingLinks | null> {
	try {
		const text = await readFile(sidecarPath(cacheDir, slug), "utf8");
		const parsed = JSON.parse(text) as StreamingLinks;
		// Guard against a hand-edited or truncated sidecar reaching the client.
		if (typeof parsed !== "object" || parsed === null) return null;
		const preview = parsePreview(parsed.preview);
		return {
			spotify: typeof parsed.spotify === "string" ? parsed.spotify : null,
			apple: typeof parsed.apple === "string" ? parsed.apple : null,
			sources: typeof parsed.sources === "object" && parsed.sources ? parsed.sources : {},
			resolvedAt: typeof parsed.resolvedAt === "string" ? parsed.resolvedAt : new Date().toISOString(),
			...(preview ? { preview } : {}),
		};
	} catch {
		return null;
	}
}

function isPreviewPick(value: unknown): value is PreviewPick {
	return typeof value === "string" && PREVIEW_PICKS.has(value);
}

/**
 * A stored `preview` is read back only if every field a device or the endpoint will use passes the same
 * checks as at resolution time (excerpt host, Apple host, non-blank name); anything else reads as absent,
 * which makes the next read resolve it again. A miss needs only its timestamp.
 */
function parsePreview(raw: unknown): PreviewLink | PreviewMiss | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const p = raw as Record<string, unknown>;
	const resolvedAt = p.resolved_at;
	if (typeof resolvedAt !== "string") return undefined;
	if (p.url === null) return { url: null, resolved_at: resolvedAt };
	const { url, apple_url: appleUrl, track_name: trackName, source, pick } = p;
	if (typeof url !== "string" || typeof appleUrl !== "string" || typeof trackName !== "string")
		return undefined;
	if (source !== "itunes" || !isPreviewPick(pick)) return undefined;
	return toPreviewLink(url, appleUrl, trackName, pick, resolvedAt) ?? undefined;
}

async function writeSidecar(cacheDir: string, slug: string, data: StreamingLinks): Promise<void> {
	const file = sidecarPath(cacheDir, slug);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export async function invalidateSidecar(cacheDir: string, slug: string): Promise<void> {
	await unlink(sidecarPath(cacheDir, slug)).catch(() => {});
}
