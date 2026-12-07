/**
 * Pulls the prod nodes the repo lacks through the old server's public read API (TRA-906, plan
 * docs/plans/sortie-dropcliff.md part 3). Since 2026-12-01 nobody has SSH on that server: `data.json` (the
 * slugs) and `node/<slug>` (`{ source, node }`, cached nodes only) are the only way out. Every answer is
 * untrusted: it is written to <out-dir>/pulled in the repo's disk format, then the whole batch is judged by
 * pull-cache-validate.ts. Without --apply nothing is written outside <out-dir>; with it, new.txt is copied
 * into the repo cache, never over an existing file. The origin comes from the target file only.
 *
 * Usage: pull-public-nodes.ts [--apply] [--out-dir <dir>] [--limit <n>] [--delay-ms <ms>]
 *   env: ODYSSEY_TARGET_FILE (default deploy/target.env), REPO_CACHE_DIR (default cache)
 * Exit: 0 validation passed (refused slugs are listed, they do not fail the run); 1 the validator failed,
 *   or a copy failed (an existing file is never overwritten); 2 usage, target file, out-dir or data.json
 *   error, before any node request.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { isValidSlug } from "../src/slug.js";
import { MAX_NODE_BYTES, nodePath, main as validate } from "./ci/pull-cache-validate.js";

export type TargetResult = { ok: true; origin: string } | { ok: false; error: string };
export type RefusedSlug = { slug: string; reason: string };
export interface PullPublicReport {
	listed: number;
	inRepo: number;
	notFetched: number; // missing from the repo, cut by --limit
	refused: RefusedSlug[];
	new: string[];
	changed: string[];
	superseded: string[];
	tombstoned: string[];
	validation: "passed" | "failed";
	copied: string[];
	stopped?: RefusedSlug; // the copy that ended --apply early, and why
}
export type PullPublicDeps = { fetch: typeof fetch; sleep(ms: number): Promise<void> };
type Options = { origin: string; repoCacheDir: string; outDir: string; apply: boolean; limit?: number };
type PullPublicOptions = Options & { delayMs: number; timeoutMs: number };
type Got = { ok: true; body: Buffer } | { ok: false; reason: string };

const MAX_LIST_BYTES = 64 * 1024 * 1024;
const REDIRECTED = "redirected or answered from another origin";
const ids = z.array(z.object({ id: z.string() }));
const listSchema = z.object({ nodes: ids, quarantine: ids.optional() });
const envelopeSchema = z.object({ source: z.string(), node: z.object({ slug: z.string() }) });

/** ODYSSEY_PUBLIC_ORIGIN, read with deploy/target.sh's rules: a line is KEY=value, a comment or blank. */
export function readPublicOrigin(targetFile: string): TargetResult {
	const fail = (error: string): TargetResult => ({ ok: false, error: `${targetFile}: ${error}` });
	let lines: string[];
	try {
		lines = readFileSync(targetFile, "utf8").split("\n");
	} catch {
		return fail("not a readable file");
	}
	lines = lines.map((l) => l.replace(/\r$/, "")).filter((l) => !/^\s*(#.*)?$/.test(l));
	if (lines.some((l) => !/^[A-Z_]+=\S+$/.test(l))) return fail("a line is not KEY=value, a comment or blank");
	const found = lines.filter((l) => l.startsWith("ODYSSEY_PUBLIC_ORIGIN=")).map((l) => l.slice(22));
	const [origin] = found;
	// No path and no trailing slash: "/api/..." is appended here.
	if (found.length !== 1 || origin === undefined || !/^https:\/\/[a-z0-9.-]+$/.test(origin)) {
		return fail("ODYSSEY_PUBLIC_ORIGIN must be set once, as https://<host>");
	}
	return { ok: true, origin };
}

/** One GET, retried once after 2 s on a network error or a 5xx; the body is read up to `max` bytes only. */
async function get(url: string, max: number, o: PullPublicOptions, deps: PullPublicDeps): Promise<Got> {
	let reason = "";
	for (let attempt = 0; attempt < 2; attempt++) {
		if (attempt > 0) await deps.sleep(2000);
		try {
			const init = { redirect: "error", signal: AbortSignal.timeout(o.timeoutMs) } as const;
			const res = await deps.fetch(url, {
				...init,
				headers: { "User-Agent": "odyssey-music pull-public-nodes" },
			});
			// fetch refuses a redirect itself; this also holds if something in between followed one.
			if (res.redirected || !URL.canParse(res.url) || new URL(res.url).origin !== o.origin) {
				await res.body?.cancel();
				return { ok: false, reason: REDIRECTED };
			}
			if (res.status === 200) return await readCapped(res, max);
			await res.body?.cancel();
			reason = res.status === 404 ? "not cached" : `http ${res.status}`;
			if (res.status < 500) break;
		} catch (e) {
			// Node's fetch refuses a redirect as "fetch failed", cause "unexpected redirect" (seen 2026-12-07,
			// review of TRA-906): it is final, not a network error to retry.
			if (e instanceof TypeError && e.cause instanceof Error && e.cause.message === "unexpected redirect") {
				return { ok: false, reason: REDIRECTED };
			}
			const timedOut = e instanceof Error && e.name === "TimeoutError";
			reason = timedOut ? "timeout" : `network error: ${e instanceof Error ? e.message : String(e)}`;
		}
	}
	return { ok: false, reason };
}

async function readCapped(res: Response, max: number): Promise<Got> {
	const reader = res.body?.getReader();
	const chunks: Uint8Array[] = [];
	for (let size = 0; reader !== undefined; ) {
		const { done, value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel(); // a runaway body is never held in memory
			return { ok: false, reason: `body larger than ${max} bytes` };
		}
		chunks.push(value);
	}
	return { ok: true, body: Buffer.concat(chunks) };
}

function parseJson(body: Buffer): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
	} catch {
		return undefined;
	}
}

/** The repo's disk format, as src/cache.ts writes it (jsonText). */
export function nodeText(node: unknown): string {
	return `${JSON.stringify(node, null, 2)}\n`;
}

/** The node as sent (zod's output would re-order its keys), or why it is refused. */
function nodeOf(slug: string, body: Buffer): { node: unknown } | { reason: string } {
	const json = parseJson(body);
	if (json === undefined) return { reason: "body is not JSON" };
	const envelope = envelopeSchema.safeParse(json);
	if (!envelope.success) return { reason: "not a { source, node: { slug } } envelope" };
	if (envelope.data.node.slug !== slug) return { reason: "node.slug is not the slug asked" };
	return { node: (json as { node: unknown }).node };
}

export function balances(r: PullPublicReport): boolean {
	const rest = r.new.length + r.superseded.length + r.tombstoned.length + r.refused.length + r.notFetched;
	return r.listed === r.inRepo + rest;
}

export async function pullPublicNodes(
	opts: PullPublicOptions,
	deps: PullPublicDeps,
): Promise<PullPublicReport> {
	const pulled = join(opts.outDir, "pulled");
	await mkdir(opts.outDir, { recursive: true });
	// Not recursive: a used out-dir would have its stale files validated, and copied, as this run's.
	await mkdir(pulled).catch((e: NodeJS.ErrnoException) => {
		throw e.code === "EEXIST" ? new Error(`${pulled} already exists: use a fresh --out-dir`) : e;
	});
	await mkdir(join(pulled, "nodes"));
	const list = await get(`${opts.origin}/api/odyssey/data.json`, MAX_LIST_BYTES, opts, deps);
	const parsed = list.ok ? listSchema.safeParse(parseJson(list.body)) : null;
	if (!parsed?.success) throw new Error(`data.json: ${list.ok ? "not { nodes: { id }[] }" : list.reason}`);
	const slugs = new Set([...parsed.data.nodes, ...(parsed.data.quarantine ?? [])].map((n) => n.id));
	const r: PullPublicReport = {
		listed: slugs.size,
		inRepo: 0,
		notFetched: 0,
		refused: [],
		new: [],
		changed: [],
		superseded: [],
		tombstoned: [],
		validation: "failed",
		copied: [],
	};
	const missing: string[] = [];
	for (const slug of slugs) {
		// Checked first: an invalid id never reaches a path or a URL.
		if (!isValidSlug(slug)) r.refused.push({ slug, reason: "invalid slug" });
		else if (existsSync(join(opts.repoCacheDir, nodePath(slug)))) r.inRepo++;
		else missing.push(slug);
	}
	const asked = missing.slice(0, opts.limit ?? missing.length);
	r.notFetched = missing.length - asked.length;
	const written: string[] = [];
	for (const slug of asked) {
		await deps.sleep(opts.delayMs);
		const got = await get(
			`${opts.origin}/api/odyssey/node/${encodeURIComponent(slug)}`,
			MAX_NODE_BYTES,
			opts,
			deps,
		);
		const judged = got.ok ? nodeOf(slug, got.body) : got;
		if ("reason" in judged) {
			r.refused.push({ slug, reason: judged.reason });
			continue;
		}
		await mkdir(join(pulled, dirname(nodePath(slug))), { recursive: true });
		await writeFile(join(pulled, nodePath(slug)), nodeText(judged.node));
		written.push(slug);
	}
	const passed = (await validate([pulled, opts.repoCacheDir, "--out-dir", opts.outDir])) === 0;
	const read = async (name: string) =>
		(await readFile(join(opts.outDir, name), "utf8").catch(() => "")).split("\n").filter((s) => s !== "");
	[r.changed, r.superseded, r.tombstoned] = [
		await read("changed.txt"),
		await read("superseded.txt"),
		await read("tombstoned.txt"),
	];
	// A failed validation empties new.txt: the report still counts those slugs, so it balances; none is copied.
	const held = new Set([...r.changed, ...r.superseded, ...r.tombstoned]);
	r.new = passed ? await read("new.txt") : written.filter((s) => !held.has(s)).sort();
	r.validation = passed ? "passed" : "failed";
	if (opts.apply && passed && balances(r)) {
		for (const slug of r.new) {
			const dest = join(opts.repoCacheDir, nodePath(slug));
			try {
				await mkdir(dirname(dest), { recursive: true });
				// "wx": a file that appeared since the selection is someone else's, never overwritten.
				await writeFile(dest, await readFile(join(pulled, nodePath(slug))), { flag: "wx", mode: 0o644 });
			} catch (e) {
				// Any failure stops the copy, and report.json still says what was copied (review, 2026-12-07).
				const code = (e as NodeJS.ErrnoException).code;
				const reason = code === "EEXIST" ? "already exists in the repo cache, not overwritten" : String(e);
				r.stopped = { slug, reason };
				break;
			}
			r.copied.push(slug);
		}
	}
	await writeFile(join(opts.outDir, "report.json"), `${JSON.stringify(r, null, 2)}\n`);
	return r;
}

const fromRepo = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const USAGE = "usage: pull-public-nodes.ts [--apply] [--out-dir <dir>] [--limit <n>] [--delay-ms <ms>]\n";
type Flags = { apply: boolean; outDir?: string; limit?: number; delayMs: number };

/** Unknown option (`--origin` included), positional, missing value or non-integer number: null. */
function flagsOf(argv: readonly string[]): Flags | null {
	const options = { apply: { type: "boolean" }, "out-dir": { type: "string" } } as const;
	const numbers = { limit: { type: "string" }, "delay-ms": { type: "string" } } as const;
	try {
		const v = parseArgs({ args: [...argv], options: { ...options, ...numbers }, strict: true }).values;
		if ([v.limit, v["delay-ms"]].some((n) => n !== undefined && !/^\d+$/.test(n))) return null;
		const flags: Flags = { apply: v.apply === true, delayMs: Number(v["delay-ms"] ?? 300) };
		if (v["out-dir"] !== undefined) flags.outDir = v["out-dir"];
		if (v.limit !== undefined) flags.limit = Number(v.limit);
		return flags;
	} catch {
		return null; // parseArgs throws on an unknown option, a positional or a missing value
	}
}

export async function main(argv: readonly string[]): Promise<number> {
	const flags = flagsOf(argv);
	if (flags === null) {
		process.stderr.write(USAGE);
		return 2;
	}
	const target = readPublicOrigin(process.env.ODYSSEY_TARGET_FILE ?? fromRepo("deploy/target.env"));
	if (!target.ok) {
		process.stderr.write(`error: ${target.error}\n`);
		return 2;
	}
	const { apply, outDir = await mkdtemp(join(tmpdir(), "pull-public-nodes-")), ...rest } = flags;
	const repoCacheDir = process.env.REPO_CACHE_DIR ?? fromRepo("cache");
	// The reports and pulled/ must never land among the committed nodes (as audit-cache.ts's --json).
	const rel = relative(resolve(repoCacheDir), resolve(outDir));
	if (rel === "" || !(rel.startsWith("..") || isAbsolute(rel))) {
		process.stderr.write(`error: --out-dir ${outDir} is inside the repo cache ${repoCacheDir}\n`);
		return 2;
	}
	const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
	let r: PullPublicReport;
	try {
		r = await pullPublicNodes(
			{ origin: target.origin, repoCacheDir, outDir, apply, timeoutMs: 15_000, ...rest },
			{ fetch, sleep },
		);
	} catch (e) {
		process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
		return 2;
	}
	const balanced = balances(r) ? "balanced" : "DOES NOT BALANCE";
	const sum = [
		r.inRepo,
		r.new.length,
		r.superseded.length,
		r.tombstoned.length,
		r.refused.length,
		r.notFetched,
	];
	console.log(
		`listed ${r.listed} = in repo + new + superseded + tombstoned + refused + not fetched = ${sum.join(" + ")}: ${balanced}`,
	);
	for (const { slug, reason } of r.refused) console.log(`refused ${JSON.stringify(slug)}: ${reason}`);
	console.log(
		`changed ${r.changed.length}, validation ${r.validation}, copied ${r.copied.length}, report ${join(outDir, "report.json")}`,
	);
	if (r.stopped) console.log(`stopped: ${r.stopped.slug}: ${r.stopped.reason}`);
	return r.validation === "passed" && balances(r) && !r.stopped ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(e: unknown) => {
			process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
			process.exit(2);
		},
	);
}
