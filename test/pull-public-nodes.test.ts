import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MAX_NODE_BYTES, nodePath } from "../scripts/ci/pull-cache-validate.js";
import { main, nodeText, type PullPublicReport, pullPublicNodes } from "../scripts/pull-public-nodes.js";
import { removeTmpDirsAfterEach, tmp, writeJson } from "./helpers/pull-cache.js";

// scripts/pull-public-nodes.ts (TRA-906): fetch and sleep are the injected boundary; the temp dirs and
// pull-cache-validate.ts are real. Every answer is built from a committed node.
removeTmpDirsAfterEach();
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const ORIGIN = "https://prod.example";
const [r1, r2] = ["track:fitna--akuma", "track:silent-witness--ub40"];
const [a, b] = ["track:sixtyten--boards-of-canada", "track:acid-tracks--phuture"];
const bytesOf = (slug: string) => readFileSync(join("cache", nodePath(slug)), "utf8");
const env = (slug: string, node: unknown = JSON.parse(bytesOf(slug))) => ({ source: "cache", node });
const url = (slug: string) => `${ORIGIN}/api/odyssey/node/${encodeURIComponent(slug)}`;
const ids = (xs: string[]) => xs.map((id) => ({ id }));

type Answer = (url: string) => Response | Promise<Response>;
/** A constructed Response has no url: give it the one a real fetch would report. */
function reply(body: unknown, at: string, status = 200, redirected = false): Response {
	const r = new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
	return Object.defineProperties(r, { url: { value: at }, redirected: { value: redirected } });
}
function ok(body: unknown): Answer {
	return (at) => reply(body, at);
}

/** `log` holds every fetch and sleep in order; `overlap` is set if two fetches ever run at once. */
function fakeServer(list: unknown, answers: Record<string, Answer>) {
	const s = { log: [] as string[], overlap: false, badInit: 0, busy: false };
	const deps = {
		sleep: async (ms: number) => void s.log.push(`sleep ${ms}`),
		fetch: async (input: string | URL | Request, init?: RequestInit) => {
			const at = String(input);
			[s.overlap, s.busy] = [s.overlap || s.busy, true];
			s.log.push(at);
			const ua = new Headers(init?.headers).get("user-agent");
			if (init?.redirect !== "error" || !init.signal || ua !== "odyssey-music pull-public-nodes") s.badInit++;
			await new Promise((done) => setTimeout(done, 1));
			s.busy = false;
			if (at === `${ORIGIN}/api/odyssey/data.json`) return reply(list, at);
			const slug = decodeURIComponent(at.slice(url("").length));
			return (answers[slug] ?? ((u) => reply("not cached", u, 404)))(at);
		},
	};
	return Object.assign(s, { deps });
}

function fixture(target = `# test\nODYSSEY_SSH_TARGET=root@prod.example\nODYSSEY_PUBLIC_ORIGIN=${ORIGIN}\n`) {
	const d = tmp("pull-public-");
	const f = { repo: join(d, "repo"), out: join(d, "out"), target: writeJson(join(d, "t.env"), target) };
	for (const slug of [r1, r2]) writeJson(join(f.repo, nodePath(slug)), bytesOf(slug));
	return f;
}
const snapshot = (dir: string) =>
	readdirSync(dir, { recursive: true, encoding: "utf8" })
		.sort()
		.map((p) => [p, statSync(join(dir, p)).isFile() && readFileSync(join(dir, p), "utf8")]);

function expectBalanced(r: PullPublicReport): void {
	const rest = r.new.length + r.superseded.length + r.tombstoned.length + r.refused.length + r.notFetched;
	expect(r.listed).toBe(r.inRepo + rest);
}

type Fixture = ReturnType<typeof fixture>;
type Server = ReturnType<typeof fakeServer>;
const BASE = { origin: ORIGIN, apply: false, delayMs: 7, timeoutMs: 15_000 };
async function pull(f: Fixture, s: Server, more: { apply?: boolean; limit?: number } = {}) {
	const r = await pullPublicNodes({ ...BASE, repoCacheDir: f.repo, outDir: f.out, ...more }, s.deps);
	expectBalanced(r);
	expect(JSON.parse(readFileSync(join(f.out, "report.json"), "utf8"))).toEqual(r);
	expect([s.overlap, s.badInit]).toEqual([false, 0]);
	return r;
}
async function runMain(f: Fixture, argv: string[], s: Server, onLog?: (line: unknown) => void) {
	vi.stubEnv("ODYSSEY_TARGET_FILE", f.target);
	vi.stubEnv("REPO_CACHE_DIR", f.repo);
	vi.stubGlobal("fetch", s.deps.fetch);
	vi.spyOn(console, "log").mockImplementation((line: unknown) => onLog?.(line));
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	return main(["--out-dir", f.out, "--delay-ms", "0", ...argv]);
}

const twoNew = () => fakeServer({ nodes: ids([a, b]) }, { [a]: ok(env(a)), [b]: ok(env(b)) });

it("preview: asks only what the repo lacks, quarantine too, one at a time, and writes only in outDir", async () => {
	const f = fixture();
	const before = snapshot(f.repo);
	const s = fakeServer(
		{ nodes: ids([r1, a]), quarantine: ids([b, r1]) },
		{ [a]: ok(env(a)), [b]: ok(env(b)) },
	);
	const r = await pull(f, s);
	expect(r).toMatchObject({ listed: 3, inRepo: 1, new: [b, a], changed: [], refused: [] });
	expect(r.validation).toBe("passed");
	expect(s.log).toEqual([`${ORIGIN}/api/odyssey/data.json`, "sleep 7", url(a), "sleep 7", url(b)]);
	expect(snapshot(f.repo)).toEqual(before);
	expect(readFileSync(join(f.out, "pulled", nodePath(a)), "utf8")).toBe(bytesOf(a));
});

it("--limit bounds the missing slugs asked; the others are notFetched", async () => {
	const s = twoNew();
	expect(await pull(fixture(), s, { limit: 1 })).toMatchObject({ new: [a], notFetched: 1 });
	expect(s.log.filter((l) => l.includes("/node/"))).toEqual([url(a)]);
});

it("--apply writes exactly the new.txt slugs, byte for byte", async () => {
	const f = fixture();
	const r = await pull(f, twoNew(), { apply: true });
	expect([r.copied, readFileSync(join(f.out, "new.txt"), "utf8")]).toEqual([[b, a], `${b}\n${a}\n`]);
	for (const slug of [a, b]) {
		const node = JSON.parse(bytesOf(slug)) as unknown;
		expect(readFileSync(join(f.repo, nodePath(slug)), "utf8")).toBe(`${JSON.stringify(node, null, 2)}\n`);
	}
	expect(readdirSync(join(f.repo, "nodes", "track")).length).toBe(4);
});

it("--apply never overwrites a file that appeared after validation, and exits 1", async () => {
	const f = fixture();
	const dest = join(f.repo, nodePath(b)); // b is copied first (new.txt is sorted)
	// A concurrent writer, in the window between validation and copy.
	const onLog = (line: unknown) => line === "validation: OK" && writeJson(dest, "theirs");
	expect(await runMain(f, ["--apply"], twoNew(), onLog)).toBe(1);
	expect([readFileSync(dest, "utf8"), existsSync(join(f.repo, nodePath(a)))]).toEqual(["theirs", false]);
});

it("--apply stops at any copy error and still writes report.json with what was copied", async () => {
	const f = fixture();
	const source = join(f.out, "pulled", nodePath(b)); // b is copied first
	const onLog = (line: unknown) => line === "validation: OK" && rmSync(source);
	expect(await runMain(f, ["--apply"], twoNew(), onLog)).toBe(1);
	const r = JSON.parse(readFileSync(join(f.out, "report.json"), "utf8")) as PullPublicReport;
	expect(r).toMatchObject({ copied: [], stopped: { slug: b, reason: expect.stringContaining("ENOENT") } });
	expect([existsSync(join(f.repo, nodePath(a))), existsSync(join(f.repo, nodePath(b)))]).toEqual([
		false,
		false,
	]);
});

it("a used out-dir is refused, with a hint, before any node request", async () => {
	const f = fixture();
	await pull(f, twoNew());
	const s = twoNew();
	const again = pullPublicNodes({ ...BASE, repoCacheDir: f.repo, outDir: f.out }, s.deps);
	await expect(again).rejects.toThrow("already exists: use a fresh --out-dir");
	expect(s.log).toEqual([]);
});

it.each([
	[["--origin", ORIGIN], undefined],
	[["--bogus"], undefined],
	[[], "# no origin\nODYSSEY_SSH_TARGET=root@prod.example\n"],
	[[], "ODYSSEY_PUBLIC_ORIGIN=http://prod.example\n"],
	[[], "ODYSSEY_PUBLIC_ORIGIN=https://prod.example/api\n"],
])("argv %j, target file %j: exit 2 before any fetch", async (argv, target) => {
	const s = twoNew();
	expect(await runMain(fixture(target), argv, s)).toBe(2);
	expect(s.log).toEqual([]);
});

it.each(["", "nodes/x"])("--out-dir <repo cache>/%j: exit 2, nothing written in the cache", async (sub) => {
	const f = fixture();
	const before = snapshot(f.repo);
	const s = twoNew();
	expect(await runMain(f, ["--out-dir", join(f.repo, sub)], s)).toBe(2);
	expect([s.log, snapshot(f.repo)]).toEqual([[], before]);
});

it("refuses each bad answer with its reason, never puts an invalid id in a URL, and carries on", async () => {
	const cases: [string, Answer, string][] = [
		["404", (u) => reply("", u, 404), "not cached"],
		["500", (u) => reply("", u, 500), "http 500"],
		["timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError")), "timeout"],
		["big", ok("x".repeat(MAX_NODE_BYTES + 1)), `body larger than ${MAX_NODE_BYTES} bytes`],
		["html", ok("<html>"), "body is not JSON"],
		["nonode", ok({ source: "cache" }), "not a { source, node: { slug } } envelope"],
		["other", ok(env(a)), "node.slug is not the slug asked"],
		["moved", () => reply(env(a), `https://evil.example/x`), "redirected or answered from another origin"],
		["redirected", (u) => reply(env(a), u, 200, true), "redirected or answered from another origin"],
		// What Node's fetch does with redirect: "error" on a 301: final, never retried.
		[
			"hop",
			() => Promise.reject(new TypeError("fetch failed", { cause: new Error("unexpected redirect") })),
			"redirected or answered from another origin",
		],
	];
	const slugs = cases.map(([k]) => `track:${k}--x`);
	const answers = Object.fromEntries(cases.map(([, answer], i) => [slugs[i], answer]));
	const s = fakeServer({ nodes: ids(["Track:Bad Slug", ...slugs, a]) }, { ...answers, [a]: ok(env(a)) });
	const r = await pull(fixture(), s);
	const refused = cases.map(([, , reason], i) => ({ slug: slugs[i], reason }));
	expect(r.refused).toEqual([{ slug: "Track:Bad Slug", reason: "invalid slug" }, ...refused]);
	expect([r.new, s.log.some((l) => l.includes("Bad"))]).toEqual([[a], false]);
	expect(s.log.join(" ")).toContain(`${url("track:500--x")} sleep 2000 ${url("track:500--x")} sleep 7`);
	expect(s.log.filter((l) => l === url("track:hop--x"))).toHaveLength(1);
});

it("a node the validator rejects fails the batch: exit 1, nothing copied even with --apply", async () => {
	const f = fixture();
	const before = snapshot(f.repo);
	const bogus = { ...(JSON.parse(bytesOf(b)) as object), bogus_field: 1 };
	const s = fakeServer({ nodes: ids([a, b]) }, { [a]: ok(env(a)), [b]: ok(env(b, bogus)) });
	expect(await runMain(f, ["--apply"], s)).toBe(1);
	const r = JSON.parse(readFileSync(join(f.out, "report.json"), "utf8")) as PullPublicReport;
	expect(r).toMatchObject({ validation: "failed", copied: [], new: [b, a] });
	expectBalanced(r);
	expect(snapshot(f.repo)).toEqual(before);
});

it("nodeText gives back the exact bytes of every committed node", () => {
	const files = readdirSync("cache/nodes", { recursive: true, encoding: "utf8" });
	const differ = files.filter((p) => {
		const bytes = p.endsWith(".json") ? readFileSync(join("cache/nodes", p), "utf8") : null;
		return bytes !== null && nodeText(JSON.parse(bytes)) !== bytes;
	});
	expect([files.length > 1000, differ]).toEqual([true, []]);
});
