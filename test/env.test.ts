import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEnv, readApnsPushConfiguration } from "../src/env.js";

// TRA-242: TAVILY_API_KEY is only required when the search provider is (or defaults to)
// "tavily". GEMINI_API_KEY and FIRECRAWL_API_KEY stay required regardless of provider.
describe("loadEnv", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("requires TAVILY_API_KEY by default (searchProvider omitted)", () => {
		vi.stubEnv("GEMINI_API_KEY", "gemini-key");
		vi.stubEnv("TAVILY_API_KEY", "");
		vi.stubEnv("FIRECRAWL_API_KEY", "firecrawl-key");

		expect(() => loadEnv()).toThrow(/TAVILY_API_KEY/);
	});

	it('requires TAVILY_API_KEY when searchProvider is explicitly "tavily"', () => {
		vi.stubEnv("GEMINI_API_KEY", "gemini-key");
		vi.stubEnv("TAVILY_API_KEY", "");
		vi.stubEnv("FIRECRAWL_API_KEY", "firecrawl-key");

		expect(() => loadEnv({ searchProvider: "tavily" })).toThrow(/TAVILY_API_KEY/);
	});

	it('does not require TAVILY_API_KEY when searchProvider is "firecrawl"', () => {
		vi.stubEnv("GEMINI_API_KEY", "gemini-key");
		vi.stubEnv("TAVILY_API_KEY", "");
		vi.stubEnv("FIRECRAWL_API_KEY", "firecrawl-key");

		const env = loadEnv({ searchProvider: "firecrawl" });

		expect(env.GEMINI_API_KEY).toBe("gemini-key");
		expect(env.FIRECRAWL_API_KEY).toBe("firecrawl-key");
		expect(env.TAVILY_API_KEY).toBe("");
	});

	it('still requires GEMINI_API_KEY and FIRECRAWL_API_KEY when searchProvider is "firecrawl"', () => {
		vi.stubEnv("GEMINI_API_KEY", "");
		vi.stubEnv("TAVILY_API_KEY", "");
		vi.stubEnv("FIRECRAWL_API_KEY", "");

		expect(() => loadEnv({ searchProvider: "firecrawl" })).toThrow(/GEMINI_API_KEY/);
		expect(() => loadEnv({ searchProvider: "firecrawl" })).toThrow(/FIRECRAWL_API_KEY/);
	});

	it("succeeds with all three keys set and no searchProvider option (unchanged default behavior)", () => {
		vi.stubEnv("GEMINI_API_KEY", "gemini-key");
		vi.stubEnv("TAVILY_API_KEY", "tavily-key");
		vi.stubEnv("FIRECRAWL_API_KEY", "firecrawl-key");

		const env = loadEnv();

		expect(env).toEqual({
			GEMINI_API_KEY: "gemini-key",
			TAVILY_API_KEY: "tavily-key",
			FIRECRAWL_API_KEY: "firecrawl-key",
		});
	});
});

// TRA-871: APNs topics are validated by shape, not by equality with a hard-coded bundle id.
describe("readApnsPushConfiguration", () => {
	const stubApns = (production: string, preview: string) => {
		vi.stubEnv("APNS_KEY_ID", "ABCDE12345");
		vi.stubEnv("APNS_TEAM_ID", "FGHIJ67890");
		vi.stubEnv("APNS_PRIVATE_KEY_PATH", "/etc/odyssey-music/apns.p8");
		vi.stubEnv("APNS_TOPIC_PRODUCTION", production);
		vi.stubEnv("APNS_TOPIC_PREVIEW", preview);
	};

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("accepts the current production and preview topics", () => {
		stubApns("com.dropcliffs.track1", "com.dropcliffs.track1.preview");

		expect(readApnsPushConfiguration()?.topics).toEqual({
			production: "com.dropcliffs.track1",
			preview: "com.dropcliffs.track1.preview",
		});
	});

	it("accepts a renamed bundle id without a server code change", () => {
		stubApns("fr.exemple.track1", "fr.exemple.track1.preview");

		expect(readApnsPushConfiguration()?.topics).toEqual({
			production: "fr.exemple.track1",
			preview: "fr.exemple.track1.preview",
		});
	});

	it("rejects swapped topics and names the faulty variable", () => {
		stubApns("com.dropcliffs.track1.preview", "com.dropcliffs.track1");

		expect(() => readApnsPushConfiguration()).toThrow(/APNS_TOPIC_PREVIEW/);
	});

	it("rejects a preview topic that is not production + .preview", () => {
		stubApns("fr.exemple.track1", "com.dropcliffs.track1.preview");

		expect(() => readApnsPushConfiguration()).toThrow(/APNS_TOPIC_PREVIEW/);
	});

	it("rejects a production topic without a dot and names the variable", () => {
		stubApns("track1", "track1.preview");

		expect(() => readApnsPushConfiguration()).toThrow(/APNS_TOPIC_PRODUCTION/);
	});

	it("rejects a production topic longer than 155 characters", () => {
		const production = `com.${"a".repeat(152)}`;
		expect(production).toHaveLength(156);
		stubApns(production, `${production}.preview`);

		expect(() => readApnsPushConfiguration()).toThrow(/APNS_TOPIC_PRODUCTION/);
	});

	it("still rejects a partial group", () => {
		stubApns("com.dropcliffs.track1", "");

		expect(() => readApnsPushConfiguration()).toThrow(
			/requires key id, team id, private key path, and both topics/,
		);
	});
});
