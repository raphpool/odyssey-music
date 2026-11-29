import { describe, expect, it } from "vitest";
import { notableTrackTitles, pickAlbumSong } from "../src/album-preview.js";
import type { AppleAlbumSong } from "../src/itunes.js";
import type { EdgeRef } from "../src/types.js";

const track = (id: string, name: string): EdgeRef => ({ slug: `track:${id}`, type: "track", name });

const edges = (
	value: Record<string, EdgeRef[] | EdgeRef>,
): { edges: Record<string, EdgeRef[] | EdgeRef> } => ({
	edges: value,
});

const t1 = track("t1", "Track One");
const t2 = track("t2", "Track Two");
const t3 = track("t3", "Track Three");
const t9 = track("t9", "Track Nine");

describe("notableTrackTitles", () => {
	const project = edges({ tracklist: [t1, t2, t3] });

	it("puts the reference track first, then notable_tracks in list order, and drops tracks off the album", () => {
		const artist = edges({ reference_track: t2, notable_tracks: [t3, t1, t9] });
		expect(notableTrackTitles(project, artist)).toEqual(["Track Two", "Track Three", "Track One"]);
	});

	it("follows notable_tracks order when there is no reference_track", () => {
		const artist = edges({ notable_tracks: [t3, t1, t9] });
		expect(notableTrackTitles(project, artist)).toEqual(["Track Three", "Track One"]);
	});

	it("lists a track once, in head position, when reference_track is also in notable_tracks", () => {
		const artist = edges({ reference_track: t2, notable_tracks: [t1, t2, t3] });
		expect(notableTrackTitles(project, artist)).toEqual(["Track Two", "Track One", "Track Three"]);
	});

	it("deduplicates repeated slugs inside notable_tracks", () => {
		const artist = edges({ notable_tracks: [t3, t3, t1] });
		expect(notableTrackTitles(project, artist)).toEqual(["Track Three", "Track One"]);
	});

	it("returns [] when the artist is null", () => {
		expect(notableTrackTitles(project, null)).toEqual([]);
	});

	it("returns [] when the project has no tracklist", () => {
		const artist = edges({ reference_track: t2, notable_tracks: [t1] });
		expect(notableTrackTitles(edges({}), artist)).toEqual([]);
		expect(notableTrackTitles(edges({ tracklist: [] }), artist)).toEqual([]);
	});

	it("treats a tracklist given as a single EdgeRef as a list of one", () => {
		const artist = edges({ reference_track: t2, notable_tracks: [t1, t3] });
		expect(notableTrackTitles(edges({ tracklist: t3 }), artist)).toEqual(["Track Three"]);
	});

	it("returns [] when neither reference_track nor notable_tracks is set", () => {
		expect(notableTrackTitles(project, edges({}))).toEqual([]);
	});

	it("returns [] when no notable track is on the album", () => {
		const artist = edges({ reference_track: t9, notable_tracks: [t9] });
		expect(notableTrackTitles(project, artist)).toEqual([]);
	});

	it("takes the title from the tracklist edge, not from the artist edge", () => {
		const artist = edges({ reference_track: track("t2", "track two (artist spelling)") });
		expect(notableTrackTitles(project, artist)).toEqual(["Track Two"]);
	});

	it("accepts a reference_track given as a one-element list", () => {
		const artist = edges({ reference_track: [t2] });
		expect(notableTrackTitles(project, artist)).toEqual(["Track Two"]);
	});
});

describe("pickAlbumSong", () => {
	const song = (trackName: string, discNumber: number, trackNumber: number) => ({
		trackName,
		discNumber,
		trackNumber,
		previewUrl: `https://audio-ssl.itunes.apple.com/${discNumber}-${trackNumber}.m4a`,
	});
	const d1t1 = song("Intro", 1, 1);
	const d1t2 = song("Windowlicker", 1, 2);
	const d2t1 = song("Nannou", 2, 1);
	const songs = [d1t1, d1t2, d2t1];

	it("lets the order of the notable titles win over the disc order", () => {
		expect(pickAlbumSong(songs, ["Nannou", "Windowlicker"])).toEqual({ song: d2t1, pick: "notable" });
	});

	it("matches on canonical equality (case)", () => {
		expect(pickAlbumSong(songs, ["WINDOWLICKER"])).toEqual({ song: d1t2, pick: "notable" });
	});

	it("matches when punctuation and spacing differ but the folded words are the same", () => {
		const hyphenated = song("Window-licker", 1, 2);
		expect(pickAlbumSong([d1t1, hyphenated], ["Window Licker"])).toEqual({
			song: hyphenated,
			pick: "notable",
		});
	});

	// canonicalName treats punctuation as a space, so "Window Licker" (two words) is NOT "Windowlicker"
	// (one word). TRA-847's acceptance text assumed the opposite; the folding is deliberate (it is shared
	// with artist credits), so this pins the real behavior instead of bending canonicalName.
	it("does not equate a split word with its joined form", () => {
		expect(pickAlbumSong(songs, ["Window Licker"])).toEqual({ song: d1t1, pick: "first_track" });
	});

	it("falls back to the first track when the notable title is a longer title", () => {
		expect(pickAlbumSong(songs, ["Windowlicker (Remix)"])).toEqual({ song: d1t1, pick: "first_track" });
	});

	it("falls back to the first track when there is no notable title", () => {
		expect(pickAlbumSong(songs, [])).toEqual({ song: d1t1, pick: "first_track" });
	});

	it("sorts by (disc, track) for the fallback instead of taking the first element", () => {
		expect(pickAlbumSong([d2t1, d1t2, d1t1], [])).toEqual({ song: d1t1, pick: "first_track" });
	});

	it("returns null when there are no songs", () => {
		expect(pickAlbumSong([], ["x"])).toBeNull();
	});

	it("skips notable titles that fold to nothing instead of matching a symbol-only song title", () => {
		const symbols = song("???", 1, 3);
		expect(pickAlbumSong([d1t1, symbols], ["!!!"])).toEqual({ song: d1t1, pick: "first_track" });
	});

	it("picks the lowest (disc, track) among several songs sharing a canonical title", () => {
		const live = song("windowlicker", 2, 5);
		expect(pickAlbumSong([live, d1t2, d1t1], ["Windowlicker"])).toEqual({ song: d1t2, pick: "notable" });
	});

	// Compile-time guard: if AppleAlbumSong drifts away from AlbumSongLike, this stops typechecking.
	it("accepts the songs returned by lookupAlbumSongs and hands back the same object", () => {
		const apple: AppleAlbumSong = {
			trackId: 42,
			trackName: "Windowlicker",
			url: "https://music.apple.com/us/album/windowlicker/1?i=42",
			discNumber: 1,
			trackNumber: 1,
			previewUrl: "https://audio-ssl.itunes.apple.com/42.m4a",
		};
		const picked = pickAlbumSong([apple], ["Windowlicker"]);
		expect(picked?.song).toBe(apple);
		expect(picked?.song.trackId).toBe(42);
	});
});
