import { notableTrackTitles } from "../album-preview.js";
import { previewsEnabled } from "../flags.js";
import { isAllowedPreviewUrl } from "../itunes.js";
import { logger } from "../logger.js";
import type { DisplayImage } from "../services/image-service.js";
import { LINKABLE_TYPES, type ResolveLinksInput, type StreamingLinks } from "../streaming-links.js";
import type { Slug } from "../types.js";
import type { MobileNode, MobileNodeReader } from "./nodes.js";
import { safePublicHttpsUrl } from "./nodes.js";

const log = logger.child({ module: "mobile-media" });

/** What a client is asked to wait before asking again when the image is still being resolved. */
export const MOBILE_RETRY_AFTER_SECONDS = 5;

interface ImageService {
	resolveDisplayImage(slug: Slug): Promise<DisplayImage>;
	warmSlug(slug: Slug): Promise<void>;
}

export interface MobileImageResponse {
	slug: Slug;
	image_url: string | null;
	source: string;
	state: "found" | "pending" | "none";
	retry_after_seconds?: number;
}

/** The 30-second excerpt of the iOS player. These four keys are the whole contract: `pick` and `resolved_at` never leave the server. */
export interface MobilePreviewLink {
	/** An https URL on a strict subdomain of itunes.apple.com or mzstatic.com, in the host shape the app accepts. */
	url: string;
	/** The music.apple.com page of the previewed song. */
	apple_url: string;
	/** Trimmed, never empty. */
	track_name: string;
	source: "itunes";
}

export interface MobileLinksResponse {
	slug: Slug;
	spotify: string | null;
	apple: string | null;
	sources: StreamingLinks["sources"];
	resolvedAt: string;
	/**
	 * Always present. null: no preview, previews switched off (ODYSSEY_PREVIEWS=0), or a preview whose
	 * url / apple_url / track_name failed validation.
	 */
	preview: MobilePreviewLink | null;
}

export class MobileProviderUnavailableError extends Error {
	constructor() {
		super("mobile provider is temporarily unavailable");
		this.name = "MobileProviderUnavailableError";
	}
}

export interface MobileMedia {
	/** Never null: a slug without a node is answered by the image service (`no-context`), not by a 404. */
	image(slug: string): Promise<MobileImageResponse>;
	links(slug: string): Promise<MobileLinksResponse | null>;
	/** Starts resolving the images of a page the client is about to ask for. Never throws. */
	warm(slug: string): Promise<void>;
}

export interface MobileMediaDependencies {
	nodes: MobileNodeReader;
	imageService: ImageService;
	resolveLinks(input: ResolveLinksInput): Promise<StreamingLinks>;
	cacheDir: string;
}

const STREAMING_HOSTS = {
	spotify: "open.spotify.com",
	apple: "music.apple.com",
} as const;

/**
 * `isAllowedPreviewUrl` accepts any strict subdomain of the allowed suffixes. The iOS app is stricter
 * (`URLValidation.previewAssetURL`): every host label must be ASCII letters, digits and hyphens, and none
 * may be punycode. An app that refuses the URL drops the whole preview without a trace, so the route stops
 * at the same line.
 */
function hasPlainHostLabels(url: string): boolean {
	try {
		return new URL(url).hostname
			.split(".")
			.every((label) => /^[a-z0-9-]+$/i.test(label) && !label.toLowerCase().startsWith("xn--"));
	} catch {
		return false;
	}
}

/**
 * The stored preview is derived from third-party sources (iTunes): like `toMobileImage`, it is checked on every
 * way out, whatever the sidecar holds. A preview with any invalid part is dropped whole, the links stay.
 */
function toMobilePreview(preview: StreamingLinks["preview"] | undefined): MobilePreviewLink | null {
	if (typeof preview !== "object" || preview === null || typeof preview.url !== "string") return null;
	const { url, apple_url: appleUrl, track_name: trackName } = preview;
	if (typeof appleUrl !== "string" || typeof trackName !== "string") return null;
	const name = trackName.trim();
	if (name === "" || !isAllowedPreviewUrl(url) || !hasPlainHostLabels(url)) return null;
	const apple = safePublicHttpsUrl(appleUrl, STREAMING_HOSTS.apple);
	if (!apple) return null;
	return { url, apple_url: apple, track_name: name, source: "itunes" };
}

function toMobileImage(image: DisplayImage): MobileImageResponse {
	if (image.state === "pending") {
		return {
			slug: image.slug,
			image_url: null,
			source: image.source,
			state: "pending",
			retry_after_seconds: image.retry_after_seconds ?? MOBILE_RETRY_AFTER_SECONDS,
		};
	}
	if (image.state === "found") {
		// The URL comes from a sidecar derived from third-party sources: it is checked on every way out.
		const imageUrl = safePublicHttpsUrl(image.image_url);
		return imageUrl
			? { slug: image.slug, image_url: imageUrl, source: image.source, state: "found" }
			: { slug: image.slug, image_url: null, source: "unsafe-url", state: "none" };
	}
	return { slug: image.slug, image_url: null, source: image.source, state: "none" };
}

export function createMobileMedia(dependencies: MobileMediaDependencies): MobileMedia {
	/**
	 * Titles of the project's tracks that its first artist's node marks as notable. Never fails the request:
	 * an artist missing from the cache or unreadable gives [], and the resolver falls back to track 1.
	 */
	async function readNotableTitles(project: MobileNode, artistSlug: string | undefined): Promise<string[]> {
		if (!artistSlug) return [];
		try {
			const artist = await dependencies.nodes.read(artistSlug);
			return notableTrackTitles(project, artist?.node ?? null);
		} catch (error) {
			log.warn("artist read failed, no notable tracks", {
				slug: project.id,
				error: error instanceof Error ? error.message : String(error),
			});
			return [];
		}
	}

	return {
		async image(slug: string): Promise<MobileImageResponse> {
			const node = await dependencies.nodes.read(slug);
			// 2026-10-16 (TRA-584): a dangling work slug answered 404, which the iOS store cached as
			// unavailable for the session. A slug without a node now goes to the service, which answers
			// from its queue and sidecars (pending / none), so the client can ask again.
			const key = (node ? node.node.id : slug) as Slug;
			try {
				return toMobileImage(await dependencies.imageService.resolveDisplayImage(key));
			} catch (error) {
				log.warn("image resolution failed", {
					slug,
					error: error instanceof Error ? error.message : String(error),
				});
				throw new MobileProviderUnavailableError();
			}
		},
		async warm(slug: string): Promise<void> {
			try {
				await dependencies.imageService.warmSlug(slug as Slug);
			} catch (error) {
				// Best effort: warming must never cost the page it was triggered by.
				log.warn("warm failed", { slug, error: error instanceof Error ? error.message : String(error) });
			}
		},
		async links(slug: string): Promise<MobileLinksResponse | null> {
			const node = await dependencies.nodes.read(slug);
			if (!node) return null;
			if (!LINKABLE_TYPES.has(node.node.type)) {
				return {
					slug: node.node.id as Slug,
					spotify: null,
					apple: null,
					sources: {},
					resolvedAt: new Date().toISOString(),
					preview: null,
				};
			}
			const artists = node.node.edges.artists;
			const firstArtistRef = Array.isArray(artists) ? artists[0] : undefined;
			const firstArtist = firstArtistRef?.name;
			// Read once: the kill switch must give the same answer to the artist read, the resolver and the output.
			const previews = previewsEnabled();
			// Only a project's preview depends on the graph: the notable tracks of its first artist (plan D3).
			const titles =
				previews && node.node.type === "project"
					? await readNotableTitles(node.node, firstArtistRef?.slug)
					: undefined;
			try {
				const resolved = await dependencies.resolveLinks({
					slug: node.node.id,
					type: node.node.type,
					name: node.node.name,
					...(firstArtist ? { artistName: firstArtist } : {}),
					...(titles ? { notableTrackTitles: titles } : {}),
					cacheDir: dependencies.cacheDir,
					previews,
				});
				const spotify = safePublicHttpsUrl(resolved.spotify, STREAMING_HOSTS.spotify);
				const apple = safePublicHttpsUrl(resolved.apple, STREAMING_HOSTS.apple);
				return {
					slug: node.node.id as Slug,
					spotify,
					apple,
					sources: {
						...(spotify && resolved.sources.spotify ? { spotify: resolved.sources.spotify } : {}),
						...(apple && resolved.sources.apple ? { apple: resolved.sources.apple } : {}),
					},
					resolvedAt: resolved.resolvedAt,
					// Under the kill switch nothing is served, even a preview the sidecar still holds.
					preview: previews ? toMobilePreview(resolved.preview) : null,
				};
			} catch {
				throw new MobileProviderUnavailableError();
			}
		},
	};
}
