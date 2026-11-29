import { describe, expect, it } from "vitest";
import type { StreamingLinks } from "../src/streaming-links.js";
import type { Slug } from "../src/types.js";
import { toWebLinksResponse } from "../src/web-links.js";

// TRA-863: the projection behind GET /links/:slug. The route test (web-links-route.test.ts) cannot reach it
// with a preview, because resolveStreamingLinks already strips one; here the input is whatever the module
// might one day return, an excerpt or an unknown field included.

const SLUG = "artist:fixture" as Slug;

const links: StreamingLinks = {
	spotify: "https://open.spotify.com/artist/4Z8W4fKeB5YxbusRsdQVPb",
	apple: "https://music.apple.com/us/artist/fixture/1",
	sources: { spotify: "musicbrainz", apple: "itunes" },
	resolvedAt: "2026-11-20T10:00:00.000Z",
};

describe("toWebLinksResponse", () => {
	it("keeps exactly the web fields, in the historical order", () => {
		const response = toWebLinksResponse(SLUG, links);
		expect(Object.keys(response)).toEqual(["slug", "spotify", "apple", "sources", "resolvedAt"]);
		expect(JSON.stringify(response)).toBe(JSON.stringify({ slug: SLUG, ...links }));
	});

	it("drops a playable preview a module would return", () => {
		const leaky: StreamingLinks = {
			...links,
			preview: {
				url: "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview/v4/aa/bb/cc/p.m4a",
				apple_url: "https://music.apple.com/us/album/fixture/2?i=3",
				track_name: "Fixture Song",
				source: "itunes",
				pick: "artist_top",
				resolved_at: "2026-11-20T10:00:00.000Z",
			},
		};
		const response = toWebLinksResponse(SLUG, leaky);
		expect(response).not.toHaveProperty("preview");
		expect(JSON.stringify(response)).not.toMatch(/audio-ssl|Fixture Song|artist_top|itunes-assets/);
		expect(Object.keys(response)).toEqual(["slug", "spotify", "apple", "sources", "resolvedAt"]);
	});

	it("drops a preview miss, and any field the module would add", () => {
		const leaky = { ...links, preview: { url: null, resolved_at: "2026-11-20T10:00:00.000Z" }, extra: 1 };
		const response = toWebLinksResponse(SLUG, leaky as StreamingLinks);
		expect(Object.keys(response)).toEqual(["slug", "spotify", "apple", "sources", "resolvedAt"]);
	});
});
