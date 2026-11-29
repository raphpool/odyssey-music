import { afterEach, describe, expect, it, vi } from "vitest";
import {
	canonicalName,
	isAllowedPreviewUrl,
	lookupAlbumSongs,
	lookupVerifiedAlbumArt,
	searchAppleEntities,
} from "../src/itunes.js";
import { jsonResponse, routedFetch } from "./images/helpers.js";

const art = (id: string): string =>
	`https://is1-ssl.mzstatic.com/image/thumb/Music/${id}/source/100x100bb.jpg`;
const art600 = (id: string): string =>
	`https://is1-ssl.mzstatic.com/image/thumb/Music/${id}/source/600x600bb.jpg`;

function itunes(results: unknown[]) {
	return routedFetch([
		["itunes.apple.com/search", () => jsonResponse({ resultCount: results.length, results })],
	]);
}

describe("lookupVerifiedAlbumArt", () => {
	it("asks for 5 results, as albums", async () => {
		const f = itunes([]);
		await lookupVerifiedAlbumArt("The Message", "Grandmaster Flash", f);
		const url = new URL(f.calls[0] ?? "");
		expect(url.searchParams.get("limit")).toBe("5");
		expect(url.searchParams.get("entity")).toBe("album");
		expect(url.searchParams.get("term")).toBe("The Message Grandmaster Flash");
	});

	it("does not give the first result to a different artist (the Earth, Wind & Fire compilation)", async () => {
		const f = itunes([
			{ collectionName: "The Message", artistName: "Earth, Wind & Fire", artworkUrl100: art("ewf") },
			{ collectionName: "The Message (Deluxe)", artistName: "Nas", artworkUrl100: art("nas") },
		]);
		await expect(lookupVerifiedAlbumArt("The Message", "Grandmaster Flash", f)).resolves.toBeNull();
	});

	it("does not give the first result to a different title", async () => {
		const f = itunes([
			{ collectionName: "Totally Other Record", artistName: "Grandmaster Flash", artworkUrl100: art("x") },
		]);
		await expect(lookupVerifiedAlbumArt("The Message", "Grandmaster Flash", f)).resolves.toBeNull();
	});

	it("skips wrong results and takes the verified one, at 600x600", async () => {
		const f = itunes([
			{ collectionName: "The Message", artistName: "Earth, Wind & Fire", artworkUrl100: art("wrong") },
			{
				collectionName: "The Message",
				artistName: "Grandmaster Flash & The Furious Five",
				artworkUrl100: art("right"),
			},
		]);
		await expect(
			lookupVerifiedAlbumArt("The Message", "Grandmaster Flash & The Furious Five", f),
		).resolves.toBe(art600("right"));
	});

	it("takes the result whose credit is exactly the asked artist, not the one that contains it", async () => {
		const f = itunes([
			{ collectionName: "New Forms", artistName: "Roni Size", artworkUrl100: art("a") },
			{ collectionName: "New Forms", artistName: "Roni Size Reprazent", artworkUrl100: art("b") },
		]);
		await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size Reprazent", f)).resolves.toBe(art600("b"));
	});

	// TRA-589: the Clicks & Cuts backfill row resolved to the cover of a different release.
	it("does not retain a longer title that only adds a volume number (Clicks & Cuts -> Clicks & Cuts 3)", async () => {
		const f = itunes([
			{ collectionName: "Clicks & Cuts 3", artistName: "Mille Plateaux", artworkUrl100: art("cc3") },
		]);
		await expect(lookupVerifiedAlbumArt("Clicks & Cuts", "Mille Plateaux", f)).resolves.toBeNull();
	});

	it.each(["Album 2", "Album Vol. 2", "Album (Vol. 2)", "Album II", "Album Part 2", "Album Live"])(
		"does not retain %s for Album (numbers and unknown suffixes are other releases)",
		async (other) => {
			const f = itunes([{ collectionName: other, artistName: "Some Artist", artworkUrl100: art("o") }]);
			await expect(lookupVerifiedAlbumArt("Album", "Some Artist", f)).resolves.toBeNull();
		},
	);

	it("does not retain a shorter title either (Clicks & Cuts 3 asked, Clicks & Cuts returned)", async () => {
		const f = itunes([
			{ collectionName: "Clicks & Cuts", artistName: "Mille Plateaux", artworkUrl100: art("cc1") },
		]);
		await expect(lookupVerifiedAlbumArt("Clicks & Cuts 3", "Mille Plateaux", f)).resolves.toBeNull();
	});

	it("still retains an exact title, across case, accents, punctuation and & / and", async () => {
		const exact = itunes([
			{ collectionName: "Clicks & Cuts", artistName: "Mille Plateaux", artworkUrl100: art("cc1") },
		]);
		await expect(lookupVerifiedAlbumArt("Clicks & Cuts", "Mille Plateaux", exact)).resolves.toBe(
			art600("cc1"),
		);
		const folded = itunes([
			{ collectionName: "CLICKS AND CUTS", artistName: "Mille Plateaux", artworkUrl100: art("cc1") },
		]);
		await expect(lookupVerifiedAlbumArt("Clicks & Cuts", "Mille Plateaux", folded)).resolves.toBe(
			art600("cc1"),
		);
		const accents = itunes([
			{ collectionName: "Dé\u0301jà Vu", artistName: "Some Artist", artworkUrl100: art("dv") },
		]);
		await expect(lookupVerifiedAlbumArt("Déjà Vu", "Some Artist", accents)).resolves.toBe(art600("dv"));
	});

	// Documented rule: trailing edition suffixes from a whitelist are ignored, nothing else is.
	it.each([
		"Album (Deluxe Edition)",
		"Album [Deluxe Edition]",
		"Album - Remastered",
		"Album (Expanded Edition)",
		"Album (Deluxe) [Remastered]",
	])("retains %s for Album (known edition suffix)", async (edition) => {
		const f = itunes([{ collectionName: edition, artistName: "Some Artist", artworkUrl100: art("e") }]);
		await expect(lookupVerifiedAlbumArt("Album", "Some Artist", f)).resolves.toBe(art600("e"));
	});

	it("retains the plain album when the asked title carries the edition suffix", async () => {
		const f = itunes([{ collectionName: "Album", artistName: "Some Artist", artworkUrl100: art("e") }]);
		await expect(lookupVerifiedAlbumArt("Album (Deluxe Edition)", "Some Artist", f)).resolves.toBe(
			art600("e"),
		);
	});

	it("never treats a numbered edition as an edition suffix (year remaster, anniversary)", async () => {
		const f = itunes([
			{ collectionName: "Album (2009 Remaster)", artistName: "Some Artist", artworkUrl100: art("a") },
			{
				collectionName: "Album (20th Anniversary Edition)",
				artistName: "Some Artist",
				artworkUrl100: art("b"),
			},
		]);
		await expect(lookupVerifiedAlbumArt("Album", "Some Artist", f)).resolves.toBeNull();
	});

	it.each([
		"Various Artists",
		"Various",
		"various artist",
		"VA",
		"V.A.",
		"V/A",
		"Various Artists & Roni Size",
	])("never retains a result credited to %s", async (credit) => {
		const f = itunes([{ collectionName: "New Forms", artistName: credit, artworkUrl100: art("va") }]);
		await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size", f)).resolves.toBeNull();
	});

	it("skips the Various Artists result and takes the real artist's", async () => {
		const f = itunes([
			{ collectionName: "New Forms", artistName: "Various Artists", artworkUrl100: art("va") },
			{ collectionName: "New Forms", artistName: "Roni Size", artworkUrl100: art("ok") },
		]);
		await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size", f)).resolves.toBe(art600("ok"));
	});

	it("does not even ask when the requested artist is Various Artists", async () => {
		const f = itunes([
			{ collectionName: "New Forms", artistName: "Various Artists", artworkUrl100: art("va") },
		]);
		for (const asked of ["Various Artists", "Various", "VA", "V.A."]) {
			await expect(lookupVerifiedAlbumArt("New Forms", asked, f)).resolves.toBeNull();
		}
		expect(f.calls).toEqual([]);
	});

	// TRA-595: another recording of the same work, credited to someone who merely includes the artist.
	describe("exact artist credit", () => {
		it("refuses a multiple credit that contains the artist (In C, Daniel Brandell, 2020)", async () => {
			const f = itunes([
				{
					collectionName: "In C",
					artistName: "Daniel Brandell, Horn Ensemble D3 & Terry Riley",
					releaseDate: "2020-05-01T07:00:00Z",
					artworkUrl100: art("d3"),
				},
			]);
			await expect(lookupVerifiedAlbumArt("In C", "Terry Riley", f)).resolves.toBeNull();
			await expect(lookupVerifiedAlbumArt("In C", "Terry Riley", f, { year: "1968" })).resolves.toBeNull();
		});

		it.each(["Roni Size Reprazent", "Roni Size & Friends", "Roni Size, DJ Krust", "Not Roni Size"])(
			"refuses the credit %s for Roni Size",
			async (credit) => {
				const f = itunes([{ collectionName: "New Forms", artistName: credit, artworkUrl100: art("c") }]);
				await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size", f)).resolves.toBeNull();
			},
		);

		it("accepts the same credit across case, accents and punctuation", async () => {
			const f = itunes([{ collectionName: "Debut", artistName: "BJÖRK", artworkUrl100: art("b") }]);
			await expect(lookupVerifiedAlbumArt("Debut", "Bjork", f)).resolves.toBe(art600("b"));
			const g = itunes([
				{ collectionName: "Bookends", artistName: "Simon and Garfunkel", artworkUrl100: art("s") },
			]);
			await expect(lookupVerifiedAlbumArt("Bookends", "Simon & Garfunkel", g)).resolves.toBe(art600("s"));
		});
	});

	describe("release year", () => {
		const reich = (artistName: string, releaseDate: string | undefined, id: string) => ({
			collectionName: "Music for 18 Musicians",
			artistName,
			artworkUrl100: art(id),
			...(releaseDate ? { releaseDate } : {}),
		});
		const ask = (f: ReturnType<typeof itunes>, year?: string) =>
			lookupVerifiedAlbumArt("Music for 18 Musicians", "Steve Reich", f, year === undefined ? {} : { year });

		it("takes the ECM 1978 release and refuses the Nonesuch 1998 re-recording (node year 1978)", async () => {
			const both = itunes([
				reich("Steve Reich", "1998-01-01T08:00:00Z", "nonesuch"),
				reich("Steve Reich", "1978-01-01T08:00:00Z", "ecm"),
			]);
			await expect(ask(both, "1978")).resolves.toBe(art600("ecm"));
			const nonesuchOnly = itunes([reich("Steve Reich", "1998-01-01T08:00:00Z", "nonesuch")]);
			await expect(ask(nonesuchOnly, "1978")).resolves.toBeNull();
		});

		it("accepts a year within one year and refuses two", async () => {
			const at = (releaseDate: string) => itunes([reich("Steve Reich", releaseDate, "r")]);
			await expect(ask(at("1976-06-01T00:00:00Z"), "1976")).resolves.toBe(art600("r"));
			await expect(ask(at("1977-01-01T08:00:00Z"), "1976")).resolves.toBe(art600("r"));
			await expect(ask(at("1975-12-31T08:00:00Z"), "1976")).resolves.toBe(art600("r"));
			await expect(ask(at("1978-01-01T08:00:00Z"), "1976")).resolves.toBeNull();
			await expect(ask(at("1974-01-01T08:00:00Z"), "1976")).resolves.toBeNull();
		});

		it("refuses a result without a readable release date when the node has a year", async () => {
			const f = itunes([reich("Steve Reich", undefined, "a"), reich("Steve Reich", "soon", "b")]);
			await expect(ask(f, "1976")).resolves.toBeNull();
		});

		it("accepts an exact credit when the node has no (usable) year, with or without a release date", async () => {
			const f = itunes([reich("Steve Reich", undefined, "a")]);
			await expect(ask(f)).resolves.toBe(art600("a"));
			await expect(ask(f, "unknown")).resolves.toBe(art600("a"));
			await expect(
				lookupVerifiedAlbumArt("Music for 18 Musicians", "Steve Reich", f, { year: undefined }),
			).resolves.toBe(art600("a"));
			const dated = itunes([reich("Steve Reich", "1998-01-01T08:00:00Z", "d")]);
			await expect(ask(dated)).resolves.toBe(art600("d"));
		});

		it("reads the year out of a dated or annotated node year", async () => {
			const f = itunes([reich("Steve Reich", "1978-01-01T08:00:00Z", "a")]);
			for (const year of ["1978", "c. 1978", "1978-03-01"]) {
				await expect(ask(f, year)).resolves.toBe(art600("a"));
			}
		});

		it("lets the closest year win among valid results", async () => {
			const f = itunes([
				reich("Steve Reich", "1977-01-01T08:00:00Z", "off-by-one"),
				reich("Steve Reich", "1976-11-01T08:00:00Z", "exact"),
				reich("Steve Reich", "1975-01-01T08:00:00Z", "other-side"),
			]);
			await expect(ask(f, "1976")).resolves.toBe(art600("exact"));
		});

		it("refuses an undecidable tie between different pictures, but not the same picture twice", async () => {
			const tie = itunes([
				reich("Steve Reich", "1975-01-01T08:00:00Z", "before"),
				reich("Steve Reich", "1977-01-01T08:00:00Z", "after"),
			]);
			await expect(ask(tie, "1976")).resolves.toBeNull();
			const sameArt = itunes([
				reich("Steve Reich", "1975-01-01T08:00:00Z", "same"),
				reich("Steve Reich", "1977-01-01T08:00:00Z", "same"),
			]);
			await expect(ask(sameArt, "1976")).resolves.toBe(art600("same"));
			const noYearTie = itunes([
				reich("Steve Reich", "1978-01-01T08:00:00Z", "ecm"),
				reich("Steve Reich", "1998-01-01T08:00:00Z", "nonesuch"),
			]);
			await expect(ask(noYearTie)).resolves.toBeNull();
		});
	});

	it("refuses an artwork URL off *.mzstatic.com", async () => {
		const f = itunes([
			{
				collectionName: "New Forms",
				artistName: "Roni Size",
				artworkUrl100: "https://evil.example/Music/x/100x100bb.jpg",
			},
			{
				collectionName: "New Forms",
				artistName: "Roni Size",
				artworkUrl100: "https://mzstatic.com/Music/x/100x100bb.jpg",
			},
			{
				collectionName: "New Forms",
				artistName: "Roni Size",
				artworkUrl100: "http://is1-ssl.mzstatic.com/Music/x/100x100bb.jpg",
			},
		]);
		await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size", f)).resolves.toBeNull();
	});

	it("returns null when the artwork is not a 100x100bb thumbnail we can upscale", async () => {
		const f = itunes([
			{
				collectionName: "New Forms",
				artistName: "Roni Size",
				artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/x/source/cover.jpg",
			},
		]);
		await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size", f)).resolves.toBeNull();
	});

	it("survives malformed results and malformed responses", async () => {
		const mixed = itunes([
			null,
			"text",
			{ collectionName: 12, artistName: "Roni Size", artworkUrl100: art("n") },
			{ collectionName: "New Forms", artistName: "Roni Size" },
			{ collectionName: "New Forms", artistName: "Roni Size", artworkUrl100: art("ok") },
		]);
		await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size", mixed)).resolves.toBe(art600("ok"));
		for (const body of [{}, { results: "nope" }, [], "html", null]) {
			const f = routedFetch([["itunes.apple.com", () => jsonResponse(body)]]);
			await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size", f)).resolves.toBeNull();
		}
	});

	it("returns null on HTTP errors and network failures", async () => {
		const down = routedFetch([["itunes.apple.com", () => new Response("", { status: 500 })]]);
		await expect(lookupVerifiedAlbumArt("New Forms", "Roni Size", down)).resolves.toBeNull();
		const boom = vi.fn(async () => {
			throw new Error("offline");
		});
		await expect(
			lookupVerifiedAlbumArt("New Forms", "Roni Size", boom as unknown as typeof fetch),
		).resolves.toBeNull();
	});

	it("cannot verify without an artist or a title, so it does not even ask", async () => {
		const f = itunes([{ collectionName: "New Forms", artistName: "Roni Size", artworkUrl100: art("a") }]);
		await expect(lookupVerifiedAlbumArt("New Forms", "  ", f)).resolves.toBeNull();
		await expect(lookupVerifiedAlbumArt("", "Roni Size", f)).resolves.toBeNull();
		expect(f.calls).toEqual([]);
	});
});

// TRA-846 (plan player-audio-preview, D1/D3): the preview is played by the device, so what we validate
// must be exactly what it will request.
describe("isAllowedPreviewUrl", () => {
	it.each([
		"https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview1/v4/a/b/c.m4a",
		"https://a1.mzstatic.com/x.m4a",
	])("accepts %s", (url) => {
		expect(isAllowedPreviewUrl(url)).toBe(true);
	});

	it.each([
		["a bare domain", "https://itunes.apple.com/x.m4a"],
		["a bare mzstatic domain", "https://mzstatic.com/x.m4a"],
		["http", "http://audio-ssl.itunes.apple.com/x"],
		["a look-alike suffix", "https://audio-ssl.itunes.apple.com.evil.example/x"],
		["a look-alike prefix", "https://evilitunes.apple.com/x"],
		["credentials", "https://user@audio-ssl.itunes.apple.com/x"],
		["a port", "https://audio-ssl.itunes.apple.com:8443/x"],
		["a non-canonical href (upper-case host)", "https://AUDIO-SSL.itunes.apple.com/x"],
		["a trailing-dot host", "https://audio-ssl.itunes.apple.com./x"],
		["an unparseable string", "not a url"],
		["an empty string", ""],
	])("refuses %s", (_label, url) => {
		expect(isAllowedPreviewUrl(url)).toBe(false);
	});
});

describe("searchAppleEntities: previewUrl and collectionId", () => {
	const PREVIEW = "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview1/v4/a/b/c.m4a";
	const song = (extra: Record<string, unknown> = {}) => ({
		wrapperType: "track",
		trackId: 281953327,
		trackName: "Windowlicker",
		artistName: "Aphex Twin",
		collectionId: 281953326,
		trackViewUrl: "https://music.apple.com/us/album/windowlicker/281953326?i=281953327&uo=4",
		previewUrl: PREVIEW,
		...extra,
	});
	const stub = (results: unknown[]) =>
		vi.stubGlobal(
			"fetch",
			routedFetch([
				["itunes.apple.com/search", () => jsonResponse({ resultCount: results.length, results })],
			]),
		);

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("gives a song candidate its previewUrl and collectionId", async () => {
		stub([song()]);
		await expect(searchAppleEntities("song", "Windowlicker Aphex Twin")).resolves.toEqual([
			{
				url: "https://music.apple.com/us/album/windowlicker/281953326?i=281953327",
				id: 281953327,
				title: "Windowlicker",
				artistName: "Aphex Twin",
				previewUrl: PREVIEW,
				collectionId: 281953326,
			},
		]);
	});

	it.each([
		["http", "http://audio-ssl.itunes.apple.com/x.m4a"],
		["an off-list host", "https://evil.example/x.m4a"],
		["a bare domain", "https://itunes.apple.com/x.m4a"],
		["not a string", 42],
	])(
		"keeps the candidate, without previewUrl, when previewUrl is refused (%s)",
		async (_label, previewUrl) => {
			stub([song({ previewUrl })]);
			const [c] = await searchAppleEntities("song", "Windowlicker");
			expect(c).toEqual({
				url: "https://music.apple.com/us/album/windowlicker/281953326?i=281953327",
				id: 281953327,
				title: "Windowlicker",
				artistName: "Aphex Twin",
				collectionId: 281953326,
			});
			expect(c).not.toHaveProperty("previewUrl");
		},
	);

	it("keeps a song without previewUrl or collectionId", async () => {
		stub([song({ previewUrl: undefined, collectionId: undefined })]);
		const [c] = await searchAppleEntities("song", "Windowlicker");
		expect(c?.id).toBe(281953327);
		expect(c).not.toHaveProperty("previewUrl");
		expect(c).not.toHaveProperty("collectionId");
	});

	it("gives an album its collectionId and never a previewUrl, even when the result carries one", async () => {
		stub([
			{
				wrapperType: "collection",
				collectionId: 281953326,
				collectionName: "Windowlicker",
				artistName: "Aphex Twin",
				collectionViewUrl: "https://music.apple.com/us/album/windowlicker/281953326?uo=4",
				previewUrl: PREVIEW,
			},
		]);
		const [c] = await searchAppleEntities("album", "Windowlicker");
		expect(c).toEqual({
			url: "https://music.apple.com/us/album/windowlicker/281953326",
			id: 281953326,
			title: "Windowlicker",
			artistName: "Aphex Twin",
			collectionId: 281953326,
		});
		expect(c).not.toHaveProperty("previewUrl");
	});

	it.each([
		["a string", "281953326"],
		["a float", 1.5],
		["a huge number", 1e300],
	])("does not trust a collectionId that is %s, on a song or an album", async (_label, collectionId) => {
		stub([song({ collectionId })]);
		const [s] = await searchAppleEntities("song", "Windowlicker");
		expect(s?.id).toBe(281953327);
		expect(s).not.toHaveProperty("collectionId");
		stub([
			{
				collectionId,
				collectionName: "Windowlicker",
				collectionViewUrl: "https://music.apple.com/us/album/windowlicker/281953326",
			},
		]);
		const [a] = await searchAppleEntities("album", "Windowlicker");
		expect(a).not.toHaveProperty("collectionId");
	});
});

describe("lookupAlbumSongs", () => {
	const PREVIEW = "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview1/v4/a/b/c.m4a";
	const track = (
		trackId: number,
		discNumber: number,
		trackNumber: number,
		extra: Record<string, unknown> = {},
	) => ({
		wrapperType: "track",
		kind: "song",
		trackId,
		trackName: `Track ${trackId}`,
		collectionId: 281953326,
		trackViewUrl: `https://music.apple.com/us/album/x/281953326?i=${trackId}&uo=4`,
		discNumber,
		trackNumber,
		previewUrl: PREVIEW,
		...extra,
	});
	const collection = { wrapperType: "collection", collectionId: 281953326, collectionName: "Windowlicker" };
	const lookup = (results: unknown) =>
		routedFetch([["itunes.apple.com/lookup", () => jsonResponse({ resultCount: 0, results })]]);

	it("asks /lookup for the songs of the collection, exactly", async () => {
		const f = lookup([]);
		await lookupAlbumSongs(281953326, f);
		expect(f.calls).toEqual(["https://itunes.apple.com/lookup?id=281953326&entity=song&limit=200"]);
	});

	// 2026-11-29 (TRA-857, review): the API's default limit of 50 rows cut a 66-track album at 50 songs.
	it("returns every song of an album longer than the API's default page of 50", async () => {
		const songs = Array.from({ length: 66 }, (_, i) => track(i + 1, Math.floor(i / 22) + 1, (i % 22) + 1));
		const result = await lookupAlbumSongs(281953326, lookup([collection, ...songs]));
		expect(result).toHaveLength(66);
		expect(result.at(-1)).toMatchObject({ discNumber: 3, trackNumber: 22 });
	});

	it("lists songs sorted by disc then track, drops the collection row and songs without a preview", async () => {
		const f = lookup([
			collection,
			track(2, 1, 2),
			track(1, 1, 1),
			track(3, 2, 1, { previewUrl: undefined }),
			track(4, 2, 2),
		]);
		await expect(lookupAlbumSongs(281953326, f)).resolves.toEqual([
			{
				trackId: 1,
				trackName: "Track 1",
				url: "https://music.apple.com/us/album/x/281953326?i=1",
				discNumber: 1,
				trackNumber: 1,
				previewUrl: PREVIEW,
			},
			{
				trackId: 2,
				trackName: "Track 2",
				url: "https://music.apple.com/us/album/x/281953326?i=2",
				discNumber: 1,
				trackNumber: 2,
				previewUrl: PREVIEW,
			},
			{
				trackId: 4,
				trackName: "Track 4",
				url: "https://music.apple.com/us/album/x/281953326?i=4",
				discNumber: 2,
				trackNumber: 2,
				previewUrl: PREVIEW,
			},
		]);
	});

	it("ignores a wrapperType other than track, even when the row looks like a song", async () => {
		const f = lookup([track(1, 1, 1, { wrapperType: "collection" }), track(2, 1, 2)]);
		const songs = await lookupAlbumSongs(281953326, f);
		expect(songs.map((s) => s.trackId)).toEqual([2]);
	});

	it("drops a song whose preview or page URL is not acceptable, and keeps the others", async () => {
		const f = lookup([
			track(1, 1, 1, { previewUrl: "http://audio-ssl.itunes.apple.com/x.m4a" }),
			track(2, 1, 2, { previewUrl: "https://evil.example/x.m4a" }),
			track(3, 1, 3, { trackViewUrl: "https://evil.example/song" }),
			track(4, 1, 4),
		]);
		const songs = await lookupAlbumSongs(281953326, f);
		expect(songs.map((s) => s.trackId)).toEqual([4]);
	});

	it("skips malformed rows without losing the valid ones", async () => {
		const f = lookup([
			null,
			"text",
			{ wrapperType: "track" },
			track(1, 1, 1, { trackNumber: "one" }),
			track(2, 1, 2),
		]);
		const songs = await lookupAlbumSongs(281953326, f);
		expect(songs.map((s) => s.trackId)).toEqual([2]);
	});

	it.each([{ results: "nope" }, {}, [], "html", null])(
		"returns [] on a malformed body (%j)",
		async (body) => {
			const f = routedFetch([["itunes.apple.com/lookup", () => jsonResponse(body)]]);
			await expect(lookupAlbumSongs(281953326, f)).resolves.toEqual([]);
		},
	);

	it("returns [] on an HTTP error", async () => {
		const f = routedFetch([["itunes.apple.com/lookup", () => new Response("", { status: 500 })]]);
		await expect(lookupAlbumSongs(281953326, f)).resolves.toEqual([]);
	});

	it("returns [] when fetch rejects", async () => {
		const boom = vi.fn(async () => {
			throw new Error("offline");
		});
		await expect(lookupAlbumSongs(281953326, boom as unknown as typeof fetch)).resolves.toEqual([]);
	});

	it("does not ask for a collection id that cannot be one", async () => {
		const f = lookup([track(1, 1, 1)]);
		for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(lookupAlbumSongs(bad, f)).resolves.toEqual([]);
		}
		expect(f.calls).toEqual([]);
	});
});

describe("canonicalName", () => {
	it("folds case and surrounding whitespace", () => {
		expect(canonicalName("WINDOWLICKER ")).toBe(canonicalName("Windowlicker"));
	});

	it("folds accents, punctuation and & / and", () => {
		expect(canonicalName("Rock & Roll")).toBe(canonicalName("Rock and Roll"));
		expect(canonicalName("Dé\u0301jà Vu")).toBe(canonicalName("Deja Vu"));
	});

	it("keeps numbers, so two volumes stay two names", () => {
		expect(canonicalName("Vol. 2")).not.toBe(canonicalName("Vol. 3"));
	});

	// Punctuation becomes a space, it is not deleted: "Windowlicker" and "Window-licker" stay two names.
	// Deleting it would change canonicalArtist too ("Roni Size, DJ Krust" would fuse into "sizedj").
	it("folds punctuation into a word break", () => {
		expect(canonicalName("Window-licker")).toBe(canonicalName("Window licker"));
		expect(canonicalName("Window-licker")).not.toBe(canonicalName("Windowlicker"));
	});
});
