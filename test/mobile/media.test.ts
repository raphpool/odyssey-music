import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeCache } from "../../src/cache.js";
import { previewsEnabled } from "../../src/flags.js";
import type { GenreRedirects } from "../../src/genre-registry.js";
import { isAllowedPreviewUrl } from "../../src/itunes.js";
import { createMobileCatalog } from "../../src/mobile/catalog.js";
import { createMobileMedia, MobileProviderUnavailableError } from "../../src/mobile/media.js";
import { createMobileNodeReader, type MobileNodeReader, safePublicHttpsUrl } from "../../src/mobile/nodes.js";
import { createMobileRouter } from "../../src/mobile/router.js";
import { createImageService, type DisplayImage } from "../../src/services/image-service.js";
import type { ResolveLinksInput, StreamingLinks } from "../../src/streaming-links.js";
import type {
	ArtistNode,
	EdgeRef,
	GenreNode,
	LabelNode,
	ProjectNode,
	Slug,
	TrackNode,
} from "../../src/types.js";

function genreNode(overrides: Partial<GenreNode> & { slug: Slug; name: string }): GenreNode {
	return {
		type: "genre",
		editorial_article: "A real long article about this genre, well past the eighty character floor. ".repeat(
			2,
		),
		editorial_definition: "A short definition.",
		citations: [{ url: "https://example.com/genre" }],
		materialized_at: new Date().toISOString(),
		parent_genres: [],
		subgenres: [],
		related_genres: [],
		key_artists: [],
		key_labels: [],
		landmark_projects: [],
		landmark_tracks: [],
		...overrides,
	};
}

function artistNode(overrides: Partial<ArtistNode> & { slug: Slug; name: string }): ArtistNode {
	return {
		type: "artist",
		editorial_article: "A real long article about this artist, well past the eighty character floor. ".repeat(
			2,
		),
		editorial_bio: "A short bio.",
		citations: [{ url: "https://example.com/artist" }],
		materialized_at: new Date().toISOString(),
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
		...overrides,
	};
}

function labelNode(overrides: Partial<LabelNode> & { slug: Slug; name: string }): LabelNode {
	return {
		type: "label",
		editorial_article: "A real long article about this label, well past the eighty character floor. ".repeat(
			2,
		),
		editorial_description: "A short description.",
		citations: [{ url: "https://example.com/label" }],
		materialized_at: new Date().toISOString(),
		genres: [],
		roster: [],
		notable_releases: [],
		...overrides,
	};
}

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
	);
});

async function get(
	port: number,
	path: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () =>
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					body: Buffer.concat(chunks).toString("utf8"),
				}),
			);
		});
		req.on("error", reject);
		req.end();
	});
}

describe("mobile media reader", () => {
	let directory: string;
	let cache: NodeCache;
	let redirects: GenreRedirects;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "odyssey-mobile-media-"));
		cache = new NodeCache(directory);
		redirects = new Map();
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	function media(resolveLinks: (input: ResolveLinksInput) => Promise<StreamingLinks>) {
		const nodes = createMobileNodeReader({ cache, redirects });
		return {
			nodes,
			media: createMobileMedia({
				nodes,
				imageService: createImageService({ cache, redirects }),
				resolveLinks,
				cacheDir: directory,
			}),
		};
	}

	it("returns null for a hostile image URL and safely terminates a cyclic image walk", async () => {
		await cache.write(
			artistNode({
				slug: "artist:hostile",
				name: "Hostile",
				photo_url: "https://user:pass@127.0.0.1:444/a.jpg",
			}),
		);
		await cache.write(
			genreNode({
				slug: "genre:a",
				name: "A",
				related_genres: [{ slug: "genre:b", type: "genre", name: "B" }],
			}),
		);
		await cache.write(
			genreNode({
				slug: "genre:b",
				name: "B",
				related_genres: [{ slug: "genre:a", type: "genre", name: "A" }],
			}),
		);
		const { media: reader } = media(async () => ({
			spotify: null,
			apple: null,
			sources: {},
			resolvedAt: "2026-01-01T00:00:00.000Z",
		}));

		// 2026-10-16 (TRA-592): a hostile photo_url is no longer served at all by the image service, so the
		// answer is "none"/"no-match". The mobile layer's own refusal of an unsafe URL (source "unsafe-url")
		// is covered by the route contract tests below, which stub the service.
		await expect(reader.image("artist:hostile")).resolves.toEqual({
			slug: "artist:hostile",
			image_url: null,
			source: "no-match",
			state: "none",
		});
		await expect(reader.image("genre:a")).resolves.toMatchObject({
			image_url: null,
			source: "no-match",
			state: "none",
		});
	});

	it("returns only public exact streaming hosts and avoids resolving genre and label links", async () => {
		await cache.write(artistNode({ slug: "artist:public", name: "Public" }));
		await cache.write(genreNode({ slug: "genre:ambient", name: "Ambient" }));
		await cache.write(labelNode({ slug: "label:quiet", name: "Quiet" }));
		let calls = 0;
		const { media: reader } = media(async (input) => {
			calls += 1;
			expect(input).not.toHaveProperty("force");
			return {
				spotify: "https://user@open.spotify.com:444/artist/x",
				apple: "https://music.apple.com/us/artist/public/1",
				sources: { spotify: "musicbrainz", apple: "itunes" },
				resolvedAt: "2026-01-01T00:00:00.000Z",
			};
		});

		await expect(reader.links("artist:public")).resolves.toEqual({
			slug: "artist:public",
			spotify: null,
			apple: "https://music.apple.com/us/artist/public/1",
			sources: { apple: "itunes" },
			resolvedAt: "2026-01-01T00:00:00.000Z",
			preview: null,
		});
		await expect(reader.links("genre:ambient")).resolves.toMatchObject({
			spotify: null,
			apple: null,
			sources: {},
			preview: null,
		});
		await expect(reader.links("label:quiet")).resolves.toMatchObject({
			spotify: null,
			apple: null,
			sources: {},
			preview: null,
		});
		expect(calls).toBe(1);
	});

	it("rejects IPv4-mapped private IPv6 URLs, including normalized forms", () => {
		expect(safePublicHttpsUrl("https://[::ffff:127.0.0.1]/cover.jpg")).toBeNull();
		expect(safePublicHttpsUrl("https://[::ffff:10.0.0.1]/cover.jpg")).toBeNull();
		expect(safePublicHttpsUrl("https://[0:0:0:0:0:ffff:127.0.0.1]/cover.jpg")).toBeNull();
	});

	it("maps provider failures to a public error without exposing its cause", async () => {
		await cache.write(artistNode({ slug: "artist:offline", name: "Offline" }));
		const { media: reader } = media(async () => {
			throw new Error("upstream key abc123 rejected");
		});

		await expect(reader.links("artist:offline")).rejects.toBeInstanceOf(MobileProviderUnavailableError);
	});

	it("serves node, image, and links routes with private 24-hour caching", async () => {
		await cache.write(
			artistNode({
				slug: "artist:cached",
				name: "Cached",
				// A stored, verified image (TRA-592: GET /image no longer serves photo_url).
				image_url: "https://coverartarchive.org/release/cached/front-500.jpg",
				image_source: "caa",
			}),
		);
		const { nodes, media: reader } = media(async () => ({
			spotify: "https://open.spotify.com/artist/cached",
			apple: null,
			sources: { spotify: "musicbrainz" },
			resolvedAt: "2026-01-01T00:00:00.000Z",
		}));
		const router = createMobileRouter({
			catalog: createMobileCatalog({ getGraph: async () => ({ nodes: [], edges: [] }) }),
			nodes,
			media: reader,
		});
		const server = createServer(async (req, res) => {
			const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
			if (!(await router.handle({ req, res, url }))) res.end();
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");

		const node = await get(address.port, "/mobile/v1/nodes/artist%3Acached");
		const image = await get(address.port, "/mobile/v1/nodes/artist%3Acached/image");
		const links = await get(address.port, "/mobile/v1/nodes/artist%3Acached/links");

		for (const response of [node, image, links])
			expect(response.headers["cache-control"]).toBe("private, max-age=86400");
		expect(JSON.parse(node.body)).toMatchObject({ source: "cache", node: { id: "artist:cached" } });
		expect(JSON.parse(image.body)).toMatchObject({
			image_url: "https://coverartarchive.org/release/cached/front-500.jpg",
			state: "found",
		});
		// A sidecar without `preview` answers what it always did, plus the always-present `preview: null`.
		expect(JSON.parse(links.body)).toEqual({
			slug: "artist:cached",
			spotify: "https://open.spotify.com/artist/cached",
			apple: null,
			sources: { spotify: "musicbrainz" },
			resolvedAt: "2026-01-01T00:00:00.000Z",
			preview: null,
		});
	});
});

describe("mobile image route contract (TRA-584)", () => {
	let directory: string;
	let cache: NodeCache;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "odyssey-mobile-image-route-"));
		cache = new NodeCache(directory);
		await cache.write(artistNode({ slug: "artist:present", name: "Present" }));
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	async function start(imageService: {
		resolveDisplayImage: (slug: Slug) => Promise<DisplayImage>;
		warmSlug: (slug: Slug) => Promise<void>;
	}): Promise<number> {
		const nodes = createMobileNodeReader({ cache, redirects: new Map() });
		const router = createMobileRouter({
			catalog: createMobileCatalog({ getGraph: async () => ({ nodes: [], edges: [] }) }),
			nodes,
			media: createMobileMedia({
				nodes,
				imageService,
				resolveLinks: async () => ({ spotify: null, apple: null, sources: {}, resolvedAt: "2026-01-01" }),
				cacheDir: directory,
			}),
		});
		const server = createServer(async (req, res) => {
			const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
			if (!(await router.handle({ req, res, url }))) res.end();
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");
		return address.port;
	}

	function answering(image: Partial<DisplayImage> & Pick<DisplayImage, "state">) {
		return {
			resolveDisplayImage: vi.fn(
				async (slug: Slug): Promise<DisplayImage> => ({
					slug,
					image_url: null,
					source: "no-context",
					...image,
				}),
			),
			warmSlug: vi.fn(async () => {}),
		};
	}

	it("answers a slug without a node with a non-cacheable none instead of a 404", async () => {
		const service = answering({ state: "none" });
		const port = await start(service);

		const response = await get(port, "/mobile/v1/nodes/project%3Anowhere/image");

		expect(response.status).toBe(200);
		expect(response.headers["cache-control"]).toBe("no-store");
		expect(JSON.parse(response.body)).toEqual({
			slug: "project:nowhere",
			image_url: null,
			source: "no-context",
			state: "none",
		});
		expect(service.resolveDisplayImage).toHaveBeenCalledWith("project:nowhere");
	});

	it("answers 202 with Retry-After while the image is pending, and never caches it", async () => {
		const port = await start(answering({ state: "pending", source: "pending", retry_after_seconds: 5 }));

		const response = await get(port, "/mobile/v1/nodes/artist%3Apresent/image");

		expect(response.status).toBe(202);
		expect(response.headers["retry-after"]).toBe("5");
		expect(response.headers["cache-control"]).toBe("no-store");
		expect(JSON.parse(response.body)).toMatchObject({
			image_url: null,
			state: "pending",
			retry_after_seconds: 5,
		});
	});

	it("serves a found image with the 24-hour private cache, as a validated public https URL", async () => {
		const service = answering({
			state: "found",
			image_url: "https://images.example.com/present.jpg",
			source: "itunes",
		});
		const port = await start(service);

		const response = await get(port, "/mobile/v1/nodes/artist%3Apresent/image");

		expect(response.status).toBe(200);
		expect(response.headers["cache-control"]).toBe("private, max-age=86400");
		expect(JSON.parse(response.body)).toEqual({
			slug: "artist:present",
			image_url: "https://images.example.com/present.jpg",
			source: "itunes",
			state: "found",
		});
		// A node that exists is asked by its canonical id.
		expect(service.resolveDisplayImage).toHaveBeenCalledWith("artist:present");
	});

	it.each([
		["a plain http URL", "http://images.example.com/present.jpg"],
		["a private host", "https://127.0.0.1/present.jpg"],
	])("turns %s into none/unsafe-url, never into a found without URL", async (_label, imageUrl) => {
		const port = await start(answering({ state: "found", image_url: imageUrl, source: "itunes" }));

		const response = await get(port, "/mobile/v1/nodes/artist%3Apresent/image");

		expect(response.status).toBe(200);
		expect(response.headers["cache-control"]).toBe("no-store");
		expect(JSON.parse(response.body)).toEqual({
			slug: "artist:present",
			image_url: null,
			source: "unsafe-url",
			state: "none",
		});
	});

	it("keeps 400 for query parameters and malformed slugs, and 503 when the service fails", async () => {
		const failing = {
			resolveDisplayImage: vi.fn(async (): Promise<DisplayImage> => {
				throw new Error("sidecar unreadable");
			}),
			warmSlug: vi.fn(async () => {}),
		};
		const port = await start(failing);

		expect((await get(port, "/mobile/v1/nodes/artist%3Apresent/image?x=1")).status).toBe(400);
		expect((await get(port, "/mobile/v1/nodes/not%20a%20slug/image")).status).toBe(400);
		const unavailable = await get(port, "/mobile/v1/nodes/artist%3Apresent/image");
		expect(unavailable.status).toBe(503);
		expect(JSON.parse(unavailable.body)).toMatchObject({ error: { code: "provider_unavailable" } });
	});

	it("warms the page once, before the page response is written", async () => {
		let warmed = false;
		const service = answering({ state: "none" });
		service.warmSlug.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
			warmed = true;
		});
		const port = await start(service);

		const response = await get(port, "/mobile/v1/nodes/artist%3Apresent");

		expect(response.status).toBe(200);
		expect(warmed).toBe(true);
		expect(service.warmSlug).toHaveBeenCalledTimes(1);
		expect(service.warmSlug).toHaveBeenCalledWith("artist:present");
		expect(response.headers["cache-control"]).toBe("private, max-age=86400");
		expect(JSON.parse(response.body)).toMatchObject({ node: { id: "artist:present" } });
	});

	it("serves the page even when warming rejects", async () => {
		const service = answering({ state: "none" });
		service.warmSlug.mockRejectedValue(new Error("disk on fire"));
		const port = await start(service);

		const response = await get(port, "/mobile/v1/nodes/artist%3Apresent");

		expect(response.status).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({ node: { id: "artist:present" } });
		expect(service.warmSlug).toHaveBeenCalledTimes(1);
	});

	it("keeps 404 for the page and the links of a slug without a node, and does not warm them", async () => {
		const service = answering({ state: "none" });
		const port = await start(service);

		expect((await get(port, "/mobile/v1/nodes/project%3Anowhere")).status).toBe(404);
		expect((await get(port, "/mobile/v1/nodes/project%3Anowhere/links")).status).toBe(404);
		expect((await get(port, "/mobile/v1/nodes/artist%3Apresent/links")).status).toBe(200);
		expect(service.warmSlug).not.toHaveBeenCalled();
	});
});

// The preview served by GET /mobile/v1/nodes/:slug/links (TRA-852). Every URL is third-party data that a device
// will fetch: it is re-checked on the way out, whatever the sidecar holds.
describe("mobile links preview (TRA-852)", () => {
	const PREVIEW_URL = "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview116/v4/ab/cd/ef/x.m4a";
	const APPLE_URL = "https://music.apple.com/us/album/windowlicker/281953326?i=281953327";

	let directory: string;
	let cache: NodeCache;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "odyssey-mobile-preview-"));
		cache = new NodeCache(directory);
		await cache.write(artistNode({ slug: "artist:aphex-twin", name: "Aphex Twin" }));
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(directory, { recursive: true, force: true });
	});

	function trackNode(slug: Slug, name: string, artist: EdgeRef): TrackNode {
		return {
			type: "track",
			slug,
			name,
			editorial_article:
				"A real long article about this track, well past the eighty character floor. ".repeat(2),
			editorial_teaser: "A short teaser.",
			citations: [{ url: "https://example.com/track" }],
			materialized_at: new Date().toISOString(),
			artists: [artist],
			genres: [],
			producers: [],
			personnel: [],
			samples: [],
			sampled_by: [],
			remixed_by: [],
		};
	}

	function projectNode(slug: Slug, name: string, artists: EdgeRef[], tracklist: EdgeRef[]): ProjectNode {
		return {
			type: "project",
			slug,
			name,
			editorial_article:
				"A real long article about this album, well past the eighty character floor. ".repeat(2),
			editorial_pitch: "A short pitch.",
			citations: [{ url: "https://example.com/project" }],
			materialized_at: new Date().toISOString(),
			artists,
			genres: [],
			tracklist,
			producers: [],
			personnel: [],
			related_projects: [],
		};
	}

	const ref = (slug: Slug, name: string): EdgeRef => ({
		slug,
		type: slug.split(":")[0] as EdgeRef["type"],
		name,
	});

	function links(preview?: unknown): StreamingLinks {
		return {
			spotify: null,
			apple: APPLE_URL,
			sources: { apple: "itunes" },
			resolvedAt: "2026-11-28T10:00:00.000Z",
			...(preview === undefined ? {} : { preview }),
		} as StreamingLinks;
	}

	function validPreview(overrides: Record<string, unknown> = {}) {
		return {
			url: PREVIEW_URL,
			apple_url: APPLE_URL,
			track_name: "Windowlicker",
			source: "itunes",
			pick: "song",
			resolved_at: "2026-11-28T10:00:00.000Z",
			...overrides,
		};
	}

	/** A media reader whose resolver answers `answer` and remembers every input it received. */
	function reading(answer: StreamingLinks) {
		const inputs: ResolveLinksInput[] = [];
		const nodes = createMobileNodeReader({ cache, redirects: new Map() });
		const read = vi.spyOn(nodes, "read");
		const reader = createMobileMedia({
			nodes,
			imageService: createImageService({ cache, redirects: new Map() }),
			resolveLinks: async (input) => {
				inputs.push(input);
				return answer;
			},
			cacheDir: directory,
		});
		return { reader, nodes, inputs, read };
	}

	async function serve(
		reader: ReturnType<typeof createMobileMedia>,
		nodes: MobileNodeReader,
	): Promise<number> {
		const router = createMobileRouter({
			catalog: createMobileCatalog({ getGraph: async () => ({ nodes: [], edges: [] }) }),
			nodes,
			media: reader,
		});
		const server = createServer(async (req, res) => {
			const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
			if (!(await router.handle({ req, res, url }))) res.end();
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");
		return address.port;
	}

	it("serves url, apple_url, track_name and source, and nothing else of the stored preview", async () => {
		const { reader } = reading(links(validPreview()));

		const response = await reader.links("artist:aphex-twin");

		expect(response?.preview).toEqual({
			url: PREVIEW_URL,
			apple_url: APPLE_URL,
			track_name: "Windowlicker",
			source: "itunes",
		});
		expect(Object.keys(response?.preview ?? {}).sort()).toEqual(["apple_url", "source", "track_name", "url"]);
		expect(response?.preview).not.toHaveProperty("pick");
		expect(response?.preview).not.toHaveProperty("resolved_at");
	});

	it("trims the track name", async () => {
		const { reader } = reading(links(validPreview({ track_name: "  Windowlicker \n" })));

		expect((await reader.links("artist:aphex-twin"))?.preview?.track_name).toBe("Windowlicker");
	});

	it.each([
		["a preview host outside the allowlist", { url: "https://evil.example/x.m4a" }],
		["the bare preview domain", { url: "https://itunes.apple.com/x.m4a" }],
		["a plain http preview", { url: "http://audio-ssl.itunes.apple.com/x.m4a" }],
		["a preview with credentials", { url: "https://user@audio-ssl.itunes.apple.com/x.m4a" }],
		["a punycode preview host", { url: "https://xn--udio-43d.mzstatic.com/x.m4a" }],
		["a preview host with an underscore", { url: "https://audio_ssl.mzstatic.com/x.m4a" }],
		["an Apple page on another host", { apple_url: "https://open.spotify.com/track/abc" }],
		["a plain http Apple page", { apple_url: "http://music.apple.com/us/album/x/1" }],
		["a blank track name", { track_name: "  " }],
		["a track name that is not a string", { track_name: 42 }],
		["an Apple page that is not a string", { apple_url: null }],
	])("serves preview null, and keeps the links, for %s", async (_label, override) => {
		const { reader } = reading(links(validPreview(override)));

		const response = await reader.links("artist:aphex-twin");

		expect(response?.preview).toBeNull();
		expect(response?.apple).toBe(APPLE_URL);
		expect(response?.sources).toEqual({ apple: "itunes" });
	});

	it.each([
		["absent", undefined],
		["a miss", { url: null, resolved_at: "2026-11-28T10:00:00.000Z" }],
		["garbage", "garbage"],
	])("serves preview null when the stored preview is %s", async (_label, stored) => {
		const { reader } = reading(links(stored));

		const response = await reader.links("artist:aphex-twin");

		expect(response).toHaveProperty("preview", null);
	});

	describe("notable tracks of a project", () => {
		const aphex = ref("artist:aphex-twin", "Aphex Twin");
		const t1 = ref("track:one--aphex-twin", "Track One");
		const t2 = ref("track:two--aphex-twin", "Track Two");
		const t3 = ref("track:three--aphex-twin", "Track Three");

		beforeEach(async () => {
			await cache.write(projectNode("project:album--aphex-twin", "Album", [aphex], [t1, t2, t3]));
			await cache.write(trackNode("track:one--aphex-twin", "Track One", aphex));
		});

		it("passes the titles the graph marks as notable, reading the first artist once", async () => {
			await cache.write(
				artistNode({
					slug: "artist:aphex-twin",
					name: "Aphex Twin",
					reference_track: t2,
					notable_tracks: [t3],
				}),
			);
			const { reader, inputs, read } = reading(links());

			await reader.links("project:album--aphex-twin");

			expect(inputs).toHaveLength(1);
			expect(inputs[0]).toMatchObject({
				slug: "project:album--aphex-twin",
				type: "project",
				artistName: "Aphex Twin",
				notableTrackTitles: ["Track Two", "Track Three"],
				previews: true,
			});
			// The project itself, then its first artist: one read more than before, and only for a project.
			expect(read.mock.calls.map(([slug]) => slug)).toEqual([
				"project:album--aphex-twin",
				"artist:aphex-twin",
			]);
		});

		it("passes [] when the first artist is not in the cache", async () => {
			await cache.write(
				projectNode("project:ghost-album--ghost", "Ghost Album", [ref("artist:ghost", "Ghost")], [t1, t2]),
			);
			const { reader, inputs } = reading(links());

			await expect(reader.links("project:ghost-album--ghost")).resolves.not.toBeNull();

			expect(inputs[0]?.notableTrackTitles).toEqual([]);
		});

		it("passes [] and still resolves when reading the artist fails", async () => {
			const { reader, nodes, inputs } = reading(links());
			const real = nodes.read.bind(nodes);
			vi.spyOn(nodes, "read").mockImplementation(async (slug) => {
				if (slug.startsWith("artist:")) throw new Error("disk on fire");
				return real(slug);
			});

			const response = await reader.links("project:album--aphex-twin");

			expect(response).not.toBeNull();
			expect(inputs[0]?.notableTrackTitles).toEqual([]);
		});

		it("passes [] for a project without any credited artist, with no extra read", async () => {
			await cache.write(projectNode("project:orphan", "Orphan", [], [t1]));
			const { reader, inputs, read } = reading(links());

			await reader.links("project:orphan");

			expect(inputs[0]?.notableTrackTitles).toEqual([]);
			expect(read).toHaveBeenCalledTimes(1);
		});

		it.each([
			["an artist", "artist:aphex-twin"],
			["a track", "track:one--aphex-twin"],
		])("does not pass notableTrackTitles for %s, and reads no other node", async (_label, slug) => {
			const { reader, inputs, read } = reading(links());

			await reader.links(slug);

			expect(inputs).toHaveLength(1);
			expect(inputs[0]).not.toHaveProperty("notableTrackTitles");
			expect(read).toHaveBeenCalledTimes(1);
		});
	});

	describe("kill switch ODYSSEY_PREVIEWS", () => {
		it("asks for previews when the variable is absent", async () => {
			vi.stubEnv("ODYSSEY_PREVIEWS", undefined);
			const { reader, inputs } = reading(links(validPreview()));

			await reader.links("artist:aphex-twin");

			expect(inputs[0]?.previews).toBe(true);
		});

		it.each(["0", "false", " FALSE "])(
			"%j: asks for no preview and serves none, even when the resolver returns one",
			async (value) => {
				vi.stubEnv("ODYSSEY_PREVIEWS", value);
				const { reader, inputs } = reading(links(validPreview()));

				const response = await reader.links("artist:aphex-twin");

				expect(inputs[0]?.previews).toBe(false);
				expect(response).toHaveProperty("preview", null);
				// The links are untouched by the switch.
				expect(response?.apple).toBe(APPLE_URL);
			},
		);

		it("reads no artist and passes no titles for a project while off", async () => {
			vi.stubEnv("ODYSSEY_PREVIEWS", "0");
			const aphex = ref("artist:aphex-twin", "Aphex Twin");
			await cache.write(
				projectNode("project:album--aphex-twin", "Album", [aphex], [ref("track:one--aphex-twin", "One")]),
			);
			const { reader, inputs, read } = reading(links());

			await reader.links("project:album--aphex-twin");

			expect(inputs[0]?.previews).toBe(false);
			expect(inputs[0]).not.toHaveProperty("notableTrackTitles");
			expect(read).toHaveBeenCalledTimes(1);
		});

		it("is read at each request, with no restart", async () => {
			const { reader, inputs } = reading(links(validPreview()));

			vi.stubEnv("ODYSSEY_PREVIEWS", "0");
			expect((await reader.links("artist:aphex-twin"))?.preview).toBeNull();
			vi.stubEnv("ODYSSEY_PREVIEWS", "1");
			expect((await reader.links("artist:aphex-twin"))?.preview).not.toBeNull();

			expect(inputs.map((input) => input.previews)).toEqual([false, true]);
			expect(previewsEnabled()).toBe(true);
			vi.stubEnv("ODYSSEY_PREVIEWS", "false");
			expect(previewsEnabled()).toBe(false);
		});
	});

	describe("route contract with the iOS app (APIModels.swift PreviewLink, URLValidation.swift)", () => {
		// The two helpers below are hand-written mirrors of ios/Track1Core/.../API/URLValidation.swift
		// (`previewAssetURL`, `providerURL`) and of the `PreviewLink` decoder in APIModels.swift: when those change,
		// update them here by hand (there is no Swift toolchain in the TypeScript run to execute the real ones).
		/** What `URLValidation.previewAssetURL` accepts: https, no credentials or port, a STRICT subdomain of
		 *  itunes.apple.com or mzstatic.com, every host label non-empty ASCII letters, digits and hyphens, none punycode. */
		function appAcceptsPreviewAsset(value: string): boolean {
			const url = new URL(value);
			const host = url.hostname.toLowerCase();
			if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
			if (!host.split(".").every((label) => /^[a-z0-9-]+$/.test(label) && !label.startsWith("xn--"))) {
				return false;
			}
			return [".itunes.apple.com", ".mzstatic.com"].some(
				(suffix) => host.endsWith(suffix) && host.length > suffix.length,
			);
		}

		/** What `URLValidation.providerURL(from:host:)` accepts for `apple_url`. */
		function appAcceptsAppleUrl(value: string): boolean {
			const url = new URL(value);
			return (
				url.protocol === "https:" &&
				!url.username &&
				!url.password &&
				!url.port &&
				url.hostname === "music.apple.com"
			);
		}

		async function routeResponse(stored: StreamingLinks) {
			const { reader, nodes } = reading(stored);
			const port = await serve(reader, nodes);
			const response = await get(port, "/mobile/v1/nodes/artist%3Aaphex-twin/links");
			return { response, body: JSON.parse(response.body) as Record<string, unknown> };
		}

		it("answers a valid preview with the exact keys and URL shapes the app accepts", async () => {
			const { response, body } = await routeResponse(links(validPreview()));

			expect(response.status).toBe(200);
			expect(response.headers["cache-control"]).toBe("private, max-age=86400");
			expect(body).toEqual({
				slug: "artist:aphex-twin",
				spotify: null,
				apple: APPLE_URL,
				sources: { apple: "itunes" },
				resolvedAt: "2026-11-28T10:00:00.000Z",
				preview: { url: PREVIEW_URL, apple_url: APPLE_URL, track_name: "Windowlicker", source: "itunes" },
			});
			const preview = body.preview as Record<string, string>;
			expect(Object.keys(preview).sort()).toEqual(["apple_url", "source", "track_name", "url"]);
			expect(appAcceptsPreviewAsset(preview.url ?? "")).toBe(true);
			expect(appAcceptsAppleUrl(preview.apple_url ?? "")).toBe(true);
			expect((preview.track_name ?? "").trim()).not.toBe("");
		});

		it("answers preview null, not an absent key, without an excerpt, and the same under the kill switch", async () => {
			const withoutExcerpt = await routeResponse(
				links({ url: null, resolved_at: "2026-11-28T10:00:00.000Z" }),
			);
			vi.stubEnv("ODYSSEY_PREVIEWS", "0");
			const switchedOff = await routeResponse(links(validPreview()));

			for (const { response, body } of [withoutExcerpt, switchedOff]) {
				expect(response.status).toBe(200);
				expect(response.headers["cache-control"]).toBe("private, max-age=86400");
				expect(body).toHaveProperty("preview", null);
				expect(body.apple).toBe(APPLE_URL);
			}
		});

		// The server allowlist (`isAllowedPreviewUrl`) is wider than the app's: the route must never emit a URL
		// the app would refuse, because the app then drops the preview silently.
		it.each(["https://xn--udio-43d.mzstatic.com/x.m4a", "https://audio_ssl.mzstatic.com/x.m4a"])(
			"never emits %s, which the server allowlist accepts and the app refuses",
			async (url) => {
				expect(isAllowedPreviewUrl(url)).toBe(true);
				expect(appAcceptsPreviewAsset(url)).toBe(false);

				const { body } = await routeResponse(links(validPreview({ url })));

				expect(body.preview).toBeNull();
			},
		);
	});
});
