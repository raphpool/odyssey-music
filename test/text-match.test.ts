import { describe, expect, it } from "vitest";
import { normalizeTokens } from "../src/text-match.js";

describe("normalizeTokens", () => {
	it("strips accents and lowercases", () => {
		expect(normalizeTokens("Tout brûle")).toEqual(["tout", "brule"]);
	});
	it("keeps mononyms >=2 chars and drops single chars", () => {
		expect(normalizeTokens("E-40 & DJ")).toEqual(["40", "and", "dj"]);
	});
});
