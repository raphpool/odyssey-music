import { describe, expect, it } from "vitest";
import { canonicalName, isAllowedPreviewUrl, lookupAlbumSongs, searchAppleEntities } from "../src/itunes.js";

// Hits the real iTunes API (excluded from `npm run test` by the *.live.test.ts pattern, not run in CI).
// Run it by hand: `npx vitest run test/itunes-preview.live.test.ts`. It checks that the hosts iTunes
// really serves previews from are accepted by PREVIEW_HOST_SUFFIXES (TRA-846, plan
// player-audio-preview D1/D3).
describe("iTunes preview (live)", () => {
	const isWindowlicker = (c: { title: string; artistName?: string | undefined }) =>
		canonicalName(c.title) === canonicalName("Windowlicker") &&
		canonicalName(c.artistName ?? "") === canonicalName("Aphex Twin");

	it("gives Windowlicker by Aphex Twin an accepted previewUrl", async () => {
		const candidates = await searchAppleEntities("song", "Windowlicker Aphex Twin", 10);
		const song = candidates.find((c) => isWindowlicker(c) && c.previewUrl !== undefined);
		expect(song, "no Windowlicker / Aphex Twin song with an accepted previewUrl").toBeDefined();
		expect(song?.previewUrl && isAllowedPreviewUrl(song.previewUrl)).toBe(true);
		expect(song?.collectionId).toBeGreaterThan(0);
	});

	it("lists the songs of its collection, sorted by disc then track", async () => {
		const candidates = await searchAppleEntities("song", "Windowlicker Aphex Twin", 10);
		const collectionId = candidates.find((c) => isWindowlicker(c) && c.collectionId)?.collectionId;
		expect(collectionId).toBeDefined();
		const songs = await lookupAlbumSongs(collectionId ?? 0);
		expect(songs.length).toBeGreaterThan(0);
		const order = songs.map((s) => s.discNumber * 1000 + s.trackNumber);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		for (const s of songs) expect(isAllowedPreviewUrl(s.previewUrl)).toBe(true);
	});
});
