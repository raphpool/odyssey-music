import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

// Preview clips are licensed "streamed only, and not downloaded, saved, cached" (plan D1 condition iv, D6),
// and the plan excludes background playback. This guard fails before any AVFoundation code can break either
// rule (TRA-850). Same layout as ios-no-webview.test.ts: the app plus the sources of the package it links.
const scannedRoots = ["ios/Track1", "ios/Track1Core/Sources"] as const;

// Same exclusions as ios-no-webview.test.ts: build output and SwiftPM editor state are not source.
// Copied rather than imported: that module exports nothing, and TRA-850 scope forbids editing it.
const skippedDirectories = new Set([".build", ".swiftpm", "DerivedData", "SourcePackages"]);

// Each of these APIs persists or re-exposes the media bytes of a stream, which the licence forbids.
const forbiddenSwift = [
	"AVAssetDownloadURLSession",
	"AVAssetDownloadTask",
	"AVAggregateAssetDownloadTask",
	"AVAssetExportSession",
	"AVAssetWriter",
	"AVAssetResourceLoaderDelegate",
].map((name) => ({ label: name, pattern: new RegExp(`\\b${name}\\b`) }));

// Declaring this key (plist or build setting) lets the app keep playing off-screen.
const infoPlistPath = "ios/Track1/Resources/Info.plist";
const projectPath = "ios/Track1.xcodeproj/project.pbxproj";
const forbiddenPlist = { label: "UIBackgroundModes", pattern: /<key>\s*UIBackgroundModes\s*<\/key>/ };
const forbiddenProject = {
	label: "INFOPLIST_KEY_UIBackgroundModes",
	pattern: /\bINFOPLIST_KEY_UIBackgroundModes\b/,
};

async function swiftFiles(directory: string): Promise<string[]> {
	const entries = await readdir(directory, { withFileTypes: true });
	const nested = await Promise.all(
		entries.map(async (entry) => {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				return skippedDirectories.has(entry.name) ? [] : swiftFiles(path);
			}
			return entry.isFile() && entry.name.endsWith(".swift") ? [path] : [];
		}),
	);
	return nested.flat().sort();
}

// The pattern must match a use, not a mention: lines whose first non-blank character is `/` are comments.
// Lines inside a /* ... */ block that do not start with `/` are still scanned (conservative on purpose).
function withoutCommentLines(source: string): string {
	return source
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("/"))
		.join("\n");
}

async function readIfPresent(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

async function swiftViolations(repository: string): Promise<string[]> {
	const violations: string[] = [];
	for (const root of scannedRoots) {
		// A temporary repository may lack a root; the real-sources tests below prove the real roots exist.
		const files = await swiftFiles(join(repository, root)).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") {
				return [];
			}
			throw error;
		});
		for (const file of files) {
			const code = withoutCommentLines(await readFile(file, "utf8"));
			for (const { label, pattern } of forbiddenSwift) {
				if (pattern.test(code)) {
					violations.push(`${relative(repository, file)}: ${label}`);
				}
			}
		}
	}
	return violations;
}

async function backgroundModeViolations(repository: string): Promise<string[]> {
	const violations: string[] = [];
	for (const [path, { label, pattern }] of [
		[infoPlistPath, forbiddenPlist],
		[projectPath, forbiddenProject],
	] as const) {
		const content = await readIfPresent(join(repository, path));
		if (content !== undefined && pattern.test(content)) {
			violations.push(`${path}: ${label}`);
		}
	}
	return violations;
}

async function violationsInRepository(repository: string): Promise<string[]> {
	return [...(await swiftViolations(repository)), ...(await backgroundModeViolations(repository))];
}

async function withTemporaryRepository(run: (repository: string) => Promise<void>): Promise<void> {
	const repository = await mkdtemp(join(tmpdir(), "track1-preview-streaming-"));
	try {
		await run(repository);
	} finally {
		await rm(repository, { recursive: true, force: true });
	}
}

async function writeIn(repository: string, path: string, content: string): Promise<void> {
	await mkdir(join(repository, path, ".."), { recursive: true });
	await writeFile(join(repository, path), content);
}

describe("Track1 preview streaming policy", () => {
	it("reads the real app sources, Info.plist and project file", async () => {
		const files = (await swiftFiles("ios/Track1")).map((file) => relative("ios/Track1", file));
		expect(files).toContain("Media/NodeImageLoader.swift");
		expect(await readIfPresent(infoPlistPath)).toBeDefined();
		expect(await readIfPresent(projectPath)).toBeDefined();
	});

	it("reads the real Track1Core sources", async () => {
		const files = (await swiftFiles("ios/Track1Core/Sources")).map((file) =>
			relative("ios/Track1Core/Sources", file),
		);
		expect(files).toContain("Track1Core/API/URLValidation.swift");
	});

	it("keeps downloading APIs and background modes out of the app and the package", async () => {
		expect(await violationsInRepository(".")).toEqual([]);
	});

	it("flags a download task in the app with its path", async () => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(repository, "ios/Track1/Media/X.swift", "let task: AVAssetDownloadTask? = nil\n");
			expect(await violationsInRepository(repository)).toEqual([
				"ios/Track1/Media/X.swift: AVAssetDownloadTask",
			]);
		});
	});

	it("flags a forbidden API in a Track1Core source file", async () => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(
				repository,
				"ios/Track1Core/Sources/Track1Core/Fake.swift",
				"final class Loader: AVAssetResourceLoaderDelegate {}\n",
			);
			expect(await violationsInRepository(repository)).toEqual([
				"ios/Track1Core/Sources/Track1Core/Fake.swift: AVAssetResourceLoaderDelegate",
			]);
		});
	});

	it("ignores a comment that only mentions the API", async () => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(
				repository,
				"ios/Track1/Media/X.swift",
				"// never use AVAssetDownloadTask\n\t/// AVAssetWriter is forbidden too\nlet streamed = true\n",
			);
			expect(await violationsInRepository(repository)).toEqual([]);
		});
	});

	it("ignores a build folder", async () => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(repository, "ios/Track1/.build/Ignored.swift", "AVAssetDownloadTask\n");
			await writeIn(repository, "ios/Track1Core/Sources/.build/Ignored.swift", "AVAssetDownloadTask\n");
			expect(await violationsInRepository(repository)).toEqual([]);
		});
	});

	it("flags UIBackgroundModes in Info.plist", async () => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(
				repository,
				infoPlistPath,
				"<plist><dict><key>UIBackgroundModes</key><array><string>audio</string></array></dict></plist>\n",
			);
			expect(await violationsInRepository(repository)).toEqual([`${infoPlistPath}: UIBackgroundModes`]);
		});
	});

	it("flags INFOPLIST_KEY_UIBackgroundModes in the project file", async () => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(repository, projectPath, "\t\tINFOPLIST_KEY_UIBackgroundModes = audio;\n");
			expect(await violationsInRepository(repository)).toEqual([
				`${projectPath}: INFOPLIST_KEY_UIBackgroundModes`,
			]);
		});
	});
});

describe("Track1 preview streaming detector", () => {
	it.each(forbiddenSwift.map(({ label }) => label))("flags %s", async (name) => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(repository, "ios/Track1/Media/X.swift", `let value = ${name}.self\n`);
			expect(await swiftViolations(repository)).toEqual([`ios/Track1/Media/X.swift: ${name}`]);
		});
	});

	it("does not flag longer identifiers or the streaming APIs", async () => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(
				repository,
				"ios/Track1/Media/X.swift",
				"import AVFoundation\nlet item = AVPlayerItem(url: url)\nlet a = MyAVAssetWriterAdapter()\nlet b = AVAssetDownloadTaskResult\n",
			);
			expect(await swiftViolations(repository)).toEqual([]);
		});
	});

	it("does not flag an Info.plist without the key", async () => {
		await withTemporaryRepository(async (repository) => {
			await writeIn(
				repository,
				infoPlistPath,
				"<plist><dict><key>UILaunchScreen</key><dict/></dict></plist>\n",
			);
			expect(await backgroundModeViolations(repository)).toEqual([]);
		});
	});
});
