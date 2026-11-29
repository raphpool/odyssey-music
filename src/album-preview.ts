import type { VizNode } from "./graph.js";
import { canonicalName } from "./itunes.js";
import type { EdgeRef } from "./types.js";

/** Edge values are a single EdgeRef or a list; absent keys read as an empty list. */
function edgeList(value: EdgeRef[] | EdgeRef | undefined): EdgeRef[] {
	if (value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

/**
 * Titles of the album's tracks that the graph marks as notable for its artist, best first.
 * Edge fields read: project.edges.tracklist (list), artist.edges.reference_track (single) and
 * artist.edges.notable_tracks (list). Membership in the album is decided by slug against the tracklist, and
 * each title comes from the TRACKLIST edge: it is the album's spelling, the one iTunes most likely reproduces.
 * Order: reference_track, then notable_tracks in list order, slugs deduplicated.
 */
export function notableTrackTitles(
	project: Pick<VizNode, "edges">,
	artist: Pick<VizNode, "edges"> | null,
): string[] {
	if (artist === null) return [];
	const titleBySlug = new Map<string, string>();
	for (const entry of edgeList(project.edges.tracklist)) {
		if (!titleBySlug.has(entry.slug)) titleBySlug.set(entry.slug, entry.name);
	}
	if (titleBySlug.size === 0) return [];

	const candidates = [...edgeList(artist.edges.reference_track), ...edgeList(artist.edges.notable_tracks)];
	const seen = new Set<string>();
	const titles: string[] = [];
	for (const candidate of candidates) {
		if (seen.has(candidate.slug)) continue;
		seen.add(candidate.slug);
		const title = titleBySlug.get(candidate.slug);
		if (title !== undefined) titles.push(title);
	}
	return titles;
}

/** Minimal shape of an iTunes album song (AppleAlbumSong satisfies it); all of them carry a previewUrl. */
export interface AlbumSongLike {
	trackName: string;
	discNumber: number;
	trackNumber: number;
	previewUrl: string;
}

export type AlbumPick = "notable" | "first_track";

function byDiscThenTrack(a: AlbumSongLike, b: AlbumSongLike): number {
	return a.discNumber - b.discNumber || a.trackNumber - b.trackNumber;
}

/**
 * First notable title (in order) whose canonicalName equals the canonicalName of a song's trackName gives
 * that song, "notable". When several songs fold to the same title, the lowest (disc, track) wins, so the
 * choice does not depend on the order the API listed them in (barring two rows with the very same disc and
 * track number, which keep their input order). Otherwise the song with the lowest (disc, track) gives
 * "first_track". null when `songs` is empty.
 */
export function pickAlbumSong<S extends AlbumSongLike>(
	songs: readonly S[],
	notableTitles: readonly string[],
): { song: S; pick: AlbumPick } | null {
	if (songs.length === 0) return null;
	const ordered = [...songs].sort(byDiscThenTrack);

	for (const title of notableTitles) {
		const wanted = canonicalName(title);
		// A title made only of symbols folds to "": it would match any other such title, so it matches nothing.
		if (wanted === "") continue;
		const match = ordered.find((song) => canonicalName(song.trackName) === wanted);
		if (match !== undefined) return { song: match, pick: "notable" };
	}

	const first = ordered[0];
	if (first === undefined) return null;
	// Fallback "first_track": hypothesis Q2b of the plan (TRA-847, part 1 task 1.2,
	// https://github.com/raphpool/odyssey-music/blob/claude/tender-pascal-rk58tg/docs/plans/player-audio-preview.md),
	// confirmed by Raphael on 2026-11-29. When no notable track is on the album we preview track 1 of disc 1
	// rather than nothing. To drop the fallback, change this single return to `return null`.
	return { song: first, pick: "first_track" };
}
