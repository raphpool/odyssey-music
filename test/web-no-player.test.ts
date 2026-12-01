// TRA-873: the web audio player was removed (D-R6: the yt-dlp bridge behind /resolve/ and /stream/ no longer
// runs anywhere). This guards against the player (markup, styles, JS singleton) creeping back into the front.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PLAYER_PATTERN = /audio|Player\b|\/resolve\/|\/stream\/|play-btn|reco-play|player-/;

const files = ["index.html", "styles.css", "design.html"];

describe("web front has no audio player", () => {
	for (const file of files) {
		it(`web/${file} contains no player pattern`, () => {
			const text = readFileSync(fileURLToPath(new URL(`../web/${file}`, import.meta.url)), "utf8");
			const hits = text
				.split("\n")
				.map((line, i) => ({ line: i + 1, text: line }))
				.filter((l) => PLAYER_PATTERN.test(l.text))
				.map((l) => `${l.line}: ${l.text.trim()}`);
			expect(hits).toEqual([]);
		});
	}
});
