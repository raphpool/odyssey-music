import type { StreamingLinks } from "./streaming-links.js";
import type { Slug } from "./types.js";

/**
 * The public GET /links/:slug payload: the links and nothing else. `preview` (and its `source`, `pick` and
 * `resolved_at`) is deliberately absent, the web client has no use for the excerpt.
 */
export type WebLinksResponse = { slug: Slug } & Pick<
	StreamingLinks,
	"spotify" | "apple" | "sources" | "resolvedAt"
>;

/**
 * 2026-11-29 (TRA-863): built field by field, never `{ slug, ...links }`. No leak was observed:
 * resolveStreamingLinks already strips `preview` unless the caller passes `previews: true`, and the web route
 * does not. But the sidecar in cache/links/ is shared with the mobile route (TRA-852), which stores a `preview`
 * there, so this route must not depend on that guarantee of another module: this is the second guard. Typed with
 * `Pick`, so a field added to StreamingLinks does not reach the web silently, nor is it forgotten without a
 * decision here.
 */
export function toWebLinksResponse(slug: Slug, links: StreamingLinks): WebLinksResponse {
	return {
		slug,
		spotify: links.spotify,
		apple: links.apple,
		sources: links.sources,
		resolvedAt: links.resolvedAt,
	};
}
