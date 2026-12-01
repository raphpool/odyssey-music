import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTmpDirsAfterEach, tmp } from "./helpers/pull-cache.js";

// Structural assertions on .github/workflows/sync-genre-cache.yml (TRA-269 / B6c), following the
// text-slice technique already used in test/top-up-genres-workflow.test.ts for the other
// workflow_dispatch job in this repo: no YAML parser dependency, just regex/string assertions on
// the raw file plus execution of the pure-logic pieces where that is safe. The steps here call out
// to deploy/sync-genre-cache.sh, which talks to a real production host over ssh/rsync -- that
// script's own behavior is covered by test/genre-cache-sync.test.ts against fake ssh/rsync/curl
// binaries. This file only tests the *wiring* around it: gating, concurrency, artifact publishing,
// and that no SERVER_* value can ever be steered by a workflow input.

const REPO_ROOT = join(__dirname, "..");
const WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/sync-genre-cache.yml");
const DEPLOY_WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/deploy.yml");

const workflow = readFileSync(WORKFLOW_PATH, "utf8");
const deployWorkflow = readFileSync(DEPLOY_WORKFLOW_PATH, "utf8");

// Same technique as test/top-up-genres-workflow.test.ts: split the job's step list on the list
// marker at its fixed indentation (6 spaces under `jobs: <id>: steps:`), so each entry starts with
// either `name: ...` or `uses: ...`.
function jobSteps(yaml: string): string[] {
	return yaml.split(/\n {6}- /).slice(1);
}

function findStep(steps: string[], nameOrUses: string): string {
	const step = steps.find((s) => s.startsWith(`name: ${nameOrUses}`) || s.startsWith(`uses: ${nameOrUses}`));
	if (!step) {
		throw new Error(`step "${nameOrUses}" not found`);
	}
	return step;
}

removeTmpDirsAfterEach();

const steps = jobSteps(workflow);
const deploySteps = jobSteps(deployWorkflow);

describe("sync-genre-cache workflow", () => {
	// TRA-573: the identity migrations run here and need MusicBrainz retries beyond the live default of 3.
	it("sets MB_MAX_ATTEMPTS to 6 at job level, so every step (preview and apply) inherits it", () => {
		const jobHeader = workflow.slice(
			workflow.indexOf("\n  sync-genre-cache:"),
			workflow.indexOf("\n    steps:"),
		);
		expect(jobHeader).toMatch(/\n {4}env:\n {6}MB_MAX_ATTEMPTS: "6"$/);
		expect(workflow).not.toMatch(/MB_MAX_ATTEMPTS: "(?!6")/);
	});

	it("is a workflow_dispatch-only trigger with a boolean apply input defaulting to false", () => {
		const onBlock = workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\nconcurrency:"));
		expect(onBlock).toMatch(/workflow_dispatch:/);
		// No push/schedule/pull_request trigger: --apply must only ever be reachable by an explicit,
		// interactive dispatch, never by a merge or a cron.
		expect(onBlock).not.toMatch(/\bpush:/);
		expect(onBlock).not.toMatch(/\bschedule:/);
		expect(onBlock).not.toMatch(/\bpull_request:/);

		const inputBlock = onBlock.slice(onBlock.indexOf("apply:"));
		expect(inputBlock).toMatch(/type:\s*boolean/);
		expect(inputBlock).toMatch(/default:\s*false/);
	});

	it("belongs to the deploy-prod concurrency group, same as the deploy job", () => {
		const concurrencyBlock = workflow.slice(workflow.indexOf("\nconcurrency:"), workflow.indexOf("\njobs:"));
		expect(concurrencyBlock).toMatch(/group:\s*deploy-prod/);
		expect(concurrencyBlock).toMatch(/cancel-in-progress:\s*false/);

		// Precondition from the ticket: a sync must not race a push-to-main deploy and restart the
		// service mid-cutover. Sharing the exact group name with deploy.yml is what serializes them.
		const deployConcurrencyBlock = deployWorkflow.slice(
			deployWorkflow.indexOf("\nconcurrency:"),
			deployWorkflow.indexOf("\njobs:"),
		);
		expect(deployConcurrencyBlock).toMatch(/group:\s*deploy-prod/);
	});

	it("pins the job timeout above deploy.yml's 15, to cover the doubled preview+apply invocation", () => {
		// Not previously pinned by any test (code-review finding): apply runs the whole
		// snapshot+union sequence twice in one job (once for the preview artifact, once again
		// inside --apply), against a real remote host and a cache/ tree that only grows, so 15
		// minutes -- fine for deploy.yml's single deploy-server.sh call -- is tight here.
		const jobBlock = workflow.slice(workflow.indexOf("\njobs:"), workflow.indexOf("\n    steps:"));
		// TRA-568: the three identity migrations alone take about 50 minutes (rate-limited MusicBrainz),
		// so the budget is 120; a cancellation in the middle of the rsync leaves a mixed state.
		const minutes = Number(/timeout-minutes:\s*(\d+)/.exec(jobBlock)?.[1]);
		expect(minutes).toBeGreaterThanOrEqual(120);
	});

	it("gives the identity manifests a job-scoped replay dir, so the apply replays the preview (TRA-568)", () => {
		expect(workflow).toMatch(/MIGRATION_REPLAY_DIR=\$RUNNER_TEMP\/migration-replay/);
	});

	it("reuses the deploy job's ssh-agent + known_hosts wrapper step verbatim", () => {
		const ours = findStep(steps, "Set up SSH");
		const theirs = findStep(deploySteps, "Set up SSH");
		expect(ours).toBe(theirs);
	});

	// TRA-869: the step that turns deploy/target.env into the host the keyscan pins and the origin the
	// smoke checks hit. Identical in the three SSH workflows, so a change of server is one file.
	it("reads deploy/target.env in a step identical to deploy.yml's, before the SSH step", () => {
		const ours = findStep(steps, "Read deployment target");
		expect(ours).toBe(findStep(deploySteps, "Read deployment target"));
		expect(ours).not.toMatch(/inputs\./);
		const order = steps.map((s) => s.split("\n")[0]);
		expect(order.indexOf("name: Read deployment target")).toBeGreaterThan(-1);
		expect(order.indexOf("name: Read deployment target")).toBeLessThan(order.indexOf("name: Set up SSH"));
		expect(workflow).not.toMatch(/46\.101\.167\.241|dropcliffs\.com/);
		expect(findStep(steps, "Set up SSH")).toContain('ssh-keyscan -H "$ODYSSEY_SSH_HOST"');
	});

	// The block is cut out of the YAML and run by bash in a scratch checkout, with a scratch GITHUB_ENV.
	it("exports the four target variables from the committed file, and fails without an origin", () => {
		const step = findStep(steps, "Read deployment target");
		const body = step
			.slice(step.indexOf("run: |\n") + "run: |\n".length)
			.split("\n")
			.map((l) => l.replace(/^ {10}/, ""))
			.join("\n");
		const runIn = (targetEnv: string) => {
			const cwd = tmp("read-target-");
			mkdirSync(join(cwd, "deploy"));
			writeFileSync(join(cwd, "deploy/target.env"), targetEnv);
			const githubEnv = join(cwd, "github_env");
			writeFileSync(githubEnv, "");
			const out = spawnSync("bash", ["-e", "-c", body], {
				cwd,
				encoding: "utf8",
				env: { PATH: process.env.PATH ?? "", GITHUB_ENV: githubEnv },
			});
			return { out, written: readFileSync(githubEnv, "utf8") };
		};
		const committed = readFileSync(join(REPO_ROOT, "deploy/target.env"), "utf8");
		const ok = runIn(committed);
		expect(ok.out.status, ok.out.stderr).toBe(0);
		const want = committed.split("\n").filter((l) => /^ODYSSEY_/.test(l));
		const host = want[0]?.replace(/^.*@/, "");
		expect(want).toHaveLength(3);
		expect(ok.written.split("\n").filter((l) => l !== "")).toEqual([...want, `ODYSSEY_SSH_HOST=${host}`]);
		// A file in the same shape, other values: nothing is read from anywhere else.
		const other = runIn(
			"# c\nODYSSEY_SSH_TARGET=deploy@203.0.113.7\r\nODYSSEY_PUBLIC_ORIGIN=https://o.example.org\nODYSSEY_WEB_ROOT=/srv/o\n",
		);
		expect(other.out.status, other.out.stderr).toBe(0);
		expect(other.written).toContain("ODYSSEY_SSH_HOST=203.0.113.7\n");

		const O = "ODYSSEY_PUBLIC_ORIGIN";
		const noOrigin = committed.replace(/^ODYSSEY_PUBLIC_ORIGIN=.*\n/m, "");
		const bad = [
			["a missing origin", noOrigin, O],
			["a malformed origin", committed.replace(/^(ODYSSEY_PUBLIC_ORIGIN=.*)$/m, "$1/x"), O],
			["a duplicated key", `${committed}ODYSSEY_WEB_ROOT=/srv/b\n`, "ODYSSEY_WEB_ROOT"],
			["a line that is not KEY=value", `${committed}export X=1\n`, "export X=1"],
		] as const;
		for (const [name, content, mention] of bad) {
			const r = runIn(content);
			expect(r.out.status, name).not.toBe(0);
			expect(r.out.stdout + r.out.stderr, name).toContain(mention);
			expect(r.written, name).toBe("");
		}
	});

	it("never derives a SERVER* value from a workflow input anywhere in the file", () => {
		// The ticket's explicit security requirement: SERVER_* is never fed from workflow inputs
		// (injection risk -- a dispatch input could otherwise redirect ssh/rsync to another host).
		// This workflow sets no SERVER* env at all (the script's own defaults are used), so the
		// stronger, simpler invariant to lock in is that no line assigns a SERVER*-named env key
		// from any `inputs.`/`github.event.inputs.` expression -- either as a YAML env mapping
		// (`SERVER_X: ${{ inputs.x }}`) or as a shell assignment inside a run: body
		// (`SERVER_X="${{ inputs.x }}"`), which the colon-only form would miss (code-review finding).
		expect(workflow).not.toMatch(/SERVER[A-Z_]*\s*:\s*.*inputs\./);
		expect(workflow).not.toMatch(/SERVER[A-Z_]*\s*=\s*.*inputs\./);
	});

	it("never sources a step-level env: value from an input, under any variable name", () => {
		// The SERVER*-named check above misses indirection: a step could set an *arbitrarily named*
		// env key from an input (`env: TARGET_HOST: ${{ inputs.apply }}`) and only build the actual
		// SERVER value from that variable inside its run: body (`export SERVER="root@$TARGET_HOST"`)
		// -- no literal "SERVER...inputs." substring ever appears, so the check above can't see it
		// (code-review mutation, confirmed to pass all 11 prior tests). None of this workflow's
		// steps need an input-derived env value at all (only `secrets.DEPLOY_SSH_KEY` is consumed),
		// so the safe, closed invariant is: no `<key>: ${{ ... inputs. ... }}` mapping anywhere,
		// except a step's own `if:` (the one place an input is legitimately read, evaluated by the
		// runner rather than substituted into a shell string) and, since TRA-464, the single
		// MIGRATION_INPUT env key: the free-text `migration` input cannot go through `if:`, and an
		// env var is the sanctioned way to hand a string to a shell without interpolating it.
		// The script whitelists every name; the dedicated test below pins that key's shape.
		const keyValueFromInputs =
			/^(?! *if:)(?![ \t]*MIGRATION_INPUT:)[ \t]*[A-Za-z_][A-Za-z0-9_]*:[ \t]*\$\{\{[^}]*\binputs\./m;
		expect(workflow).not.toMatch(keyValueFromInputs);
	});

	it("never interpolates the apply input directly inside a run: step body", () => {
		// Same forbidden-pattern check as test/top-up-genres-workflow.test.ts: an `${{ inputs.* }}`
		// or `${{ github.event.inputs.* }}` expression must only ever appear in a step-level `if:`
		// (evaluated by the runner), never substituted into a shell string a step executes.
		//
		// A step written as a single line (`- run: npm ci`, no `name:`) has its `run:` key at the
		// very start of the sliced step string, not preceded by `\n        ` the way a multi-line
		// `name: X\n        run: |` step's is -- the old `indexOf("\n        run:")` silently
		// skipped every such step (code-review mutation: `- run: npm ci` -> `- run: npm ci
		// --registry "${{ inputs.apply }}"` passed all 11 tests). Match `run:` at the start of the
		// step or after a newline, at any indentation, to cover both forms.
		expect(steps.length).toBeGreaterThan(0);
		let stepsWithRunBody = 0;
		for (const step of steps) {
			const runMatch = step.match(/(?:^|\n) *run:([\s\S]*)/);
			if (!runMatch) continue;
			stepsWithRunBody++;
			const body = runMatch[1] ?? "";
			expect(body).not.toMatch(/\$\{\{[^}]*\binputs\./);
		}
		// Guards the guard: if the extraction regex ever stops matching anything (e.g. the workflow's
		// indentation changes), this test would silently check zero steps and always pass.
		expect(stepsWithRunBody).toBeGreaterThanOrEqual(7);
	});

	// TRA-464: the migration channel. The input is free text typed by a dispatcher, so it reaches the
	// shell only through one env var and comes out as `--migration <name>` arguments; the script's own
	// whitelist (test/genre-cache-sync.test.ts) is what rejects a hostile name.
	it("accepts a string `migration` input, empty by default, and passes it to both script runs as --migration", () => {
		const onBlock = workflow.slice(workflow.indexOf("\non:"), workflow.indexOf("\nconcurrency:"));
		const inputBlock = onBlock.slice(onBlock.indexOf("      migration:"));
		expect(inputBlock).toMatch(/type:\s*string/);
		expect(inputBlock).toMatch(/default:\s*""/);

		for (const stepName of ["Preview genre-cache sync", "Apply genre-cache sync"]) {
			const step = findStep(steps, stepName);
			// The only input-derived env mapping, and the only way the value is read in the body.
			expect(step).toMatch(/\n {10}MIGRATION_INPUT: \$\{\{ inputs\.migration \}\}\n/);
			expect(step).toMatch(/read -r -a MIGRATION_NAMES <<< "\$MIGRATION_INPUT"/);
			expect(step).toMatch(/MIGRATION_ARGS\+=\(--migration "\$NAME"\)/);
			// With no migration given the script is called exactly as before.
			expect(step).toMatch(/\$\{MIGRATION_ARGS\[@\]\+"\$\{MIGRATION_ARGS\[@\]\}"\}/);
		}
		// Nothing but the Preview and Apply steps takes the input.
		expect(workflow.match(/inputs\.migration/g)?.length).toBe(2);
	});

	// Runs the step's own argument-building lines (extracted from the YAML, so this cannot drift from
	// what the runner executes) under the runner's bash, and prints one argument per line.
	it.each(["Preview genre-cache sync", "Apply genre-cache sync"])(
		"%s turns the migration input into literal --migration arguments, never into shell",
		(stepName) => {
			const step = findStep(steps, stepName);
			const start = step.indexOf("MIGRATION_ARGS=()");
			const snippet = step.slice(start, step.indexOf("\n          bash deploy/sync-genre-cache.sh"));
			expect(start).toBeGreaterThan(-1);
			// /bin/bash is 3.2 on the macOS runner: that is the bash this must hold under.
			const runSnippet = (input: string) => {
				const printArgs = "printf '%s\\n' ${MIGRATION_ARGS[@]+\"${MIGRATION_ARGS[@]}\"}";
				return spawnSync("bash", ["-c", `set -euo pipefail\n${snippet}\n${printArgs}`], {
					encoding: "utf8",
					env: { ...process.env, MIGRATION_INPUT: input },
				});
			};
			const argsFor = (input: string): string[] => {
				const out = runSnippet(input);
				expect(out.status).toBe(0);
				return out.stdout.split("\n").filter((l) => l !== "");
			};
			// Review N5: refused outright (non-zero, no argument printed), never normalized.
			for (const bad of ["2026-10-15-a b", "2026-10-15-a\n2026-10-16-b", "2026-10-15-a\r", "a,\tb c"]) {
				const out = runSnippet(bad);
				expect(out.status, JSON.stringify(bad)).not.toBe(0);
				expect(out.stdout).toBe("");
				expect(out.stderr).toMatch(/single line|whitespace/);
			}
			expect(argsFor("")).toEqual([]);
			expect(argsFor("2026-10-15-a, 2026-10-16-b")).toEqual([
				"--migration",
				"2026-10-15-a",
				"--migration",
				"2026-10-16-b",
			]);
			// A hostile name stays ONE literal argument; the script's whitelist is what rejects it.
			expect(argsFor("2026-10-15-a;$(id)&`id`")).toEqual(["--migration", "2026-10-15-a;$(id)&`id`"]);
		},
	);

	it("always builds and publishes the preview before any apply step can run", () => {
		const previewIndex = workflow.indexOf("- name: Preview genre-cache sync");
		const uploadIndex = workflow.indexOf("- name: Upload preview artifact");
		const applyIndex = workflow.indexOf("- name: Apply genre-cache sync");
		expect(previewIndex).toBeGreaterThan(-1);
		expect(uploadIndex).toBeGreaterThan(previewIndex);
		expect(applyIndex).toBeGreaterThan(uploadIndex);

		const preview = findStep(steps, "Preview genre-cache sync");
		// No `if:` on the preview step: it is unconditional, unlike the apply/smoke steps below.
		expect(preview).not.toMatch(/\n {8}if:/);
		expect(preview).toMatch(
			/bash deploy\/sync-genre-cache\.sh \$\{MIGRATION_ARGS\[@\]\+"\$\{MIGRATION_ARGS\[@\]\}"\} 2>&1 \| tee/,
		);
		// `set -euo pipefail` (not just `-eu`) is required here: without `pipefail`, a failing
		// script piped into `tee` would still exit 0 and the step would report success.
		expect(preview).toMatch(/set -euo pipefail/);
	});

	it("publishes the preview log as an artifact unconditionally, even on failure", () => {
		const upload = findStep(steps, "Upload preview artifact");
		expect(upload).toMatch(/if:\s*always\(\)/);
		expect(upload).toMatch(/uses:\s*actions\/upload-artifact@v4/);
		expect(upload).toMatch(/if-no-files-found:\s*error/);
		expect(upload).toMatch(/genre-cache-sync-preview\.log/);
	});

	it("gates --apply on the boolean dispatch input alone, and tees its output to a log", () => {
		const apply = findStep(steps, "Apply genre-cache sync");
		expect(apply).toMatch(/if:\s*\$\{\{\s*inputs\.apply\s*\}\}/);
		expect(apply).toMatch(/bash deploy\/sync-genre-cache\.sh --apply/);
		// The archive path and smoke-retry output are the script's own stdout/stderr; nothing here
		// discards it -- it lands in the job log, and is also teed to a file for the artifact
		// upload below ("imprimée", plus a durable copy of the rollback pointer on failure).
		expect(apply).not.toMatch(/>\s*\/dev\/null/);
		expect(apply).toMatch(
			/bash deploy\/sync-genre-cache\.sh --apply \$\{MIGRATION_ARGS\[@\]\+"\$\{MIGRATION_ARGS\[@\]\}"\} 2>&1 \| tee/,
		);
		expect(apply).toMatch(/genre-cache-sync-apply\.log/);
		// Same invariant as Preview, and it was the only one of the two left unpinned (second
		// review round): without `pipefail`, a failing --apply piped into `tee` returns tee's 0 and
		// a half-finished sync reports success -- on the step that stops the writer.
		expect(apply).toMatch(/set -euo pipefail/);
	});

	it("publishes the apply log as an artifact even if --apply fails partway, but not when apply never ran", () => {
		const apply = findStep(steps, "Apply genre-cache sync");
		expect(apply).toMatch(/^\s*id:\s*apply\s*$/m);

		const upload = findStep(steps, "Upload apply artifact");
		// Keyed on the Apply step's own outcome (via its `id: apply` above), not `always() &&
		// inputs.apply`: an `if:` with no status-check function is implicitly ANDed with success(),
		// so when Preview fails, Apply is skipped (outcome "skipped") -- the old condition still
		// tried to upload here, found no log, and failed on if-no-files-found: error, adding a
		// second, confusing failure to an already-red job (code-review finding). And always(), not
		// !cancelled() (second review round): GitHub reports a timeout-minutes overrun as a
		// cancellation, which is the one moment this pointer matters most -- the job cut mid---apply,
		// after the archive and the stop. !cancelled() skipped the upload exactly there.
		expect(upload).toMatch(/if:\s*\$\{\{\s*always\(\)\s*&&\s*steps\.apply\.outcome\s*!=\s*'skipped'\s*\}\}/);
		expect(upload).not.toMatch(/if:\s*always\(\)\s*&&\s*inputs\.apply/);
		expect(upload).toMatch(/uses:\s*actions\/upload-artifact@v4/);
		expect(upload).toMatch(/if-no-files-found:\s*error/);
		expect(upload).toMatch(/genre-cache-sync-apply\.log/);
	});

	it("verifies the server's data.json taxonomy after a real apply, computed from data/genre-taxonomy.json, not hardcoded", () => {
		const dataJsonSmoke = findStep(steps, "Smoke - server data.json");
		expect(dataJsonSmoke).toMatch(/if:\s*\$\{\{\s*inputs\.apply\s*\}\}/);
		expect(dataJsonSmoke).toMatch(/curl -fsS "\$ODYSSEY_PUBLIC_ORIGIN\/api\/odyssey\/data\.json"/);
		// Base structural check (kept): the endpoint actually responds with a real nodes array.
		expect(dataJsonSmoke).toMatch(/\.nodes \| type\) == "array" and \(\.nodes \| length > 0\)/);

		// The real outcome this ticket ships: a `nodes`-only check already passes today, before any
		// sync ever runs -- prod serves ~1600 unrelated nodes and 0 published genre choices
		// (code-review finding, measured against the live server). `taxonomy` is entirely absent
		// from the response whenever src/graph.ts's "degrade" mode fails to project it, so the smoke
		// must assert on `.taxonomy.genres` specifically, with a floor computed IN THIS STEP from
		// data/genre-taxonomy.json -- the exact file deploy-server.sh ships -- never a literal count
		// (the published total moves with every publish PR, e.g. TRA-204/TRA-210, and again here).
		expect(dataJsonSmoke).toMatch(
			/EXPECTED_CHOICES="\$\(jq '\[\.genres\[\] \| select\(\.published == true\)\] \| length' data\/genre-taxonomy\.json\)"/,
		);
		expect(dataJsonSmoke).toMatch(/--argjson expected "\$EXPECTED_CHOICES"/);
		expect(dataJsonSmoke).toMatch(
			/\(\.taxonomy\.genres \| type\) == "array" and \(\.taxonomy\.genres \| length\) >= \$expected/,
		);

		// The two exhaustive families (house-techno, hip-hop-r-n-b) get the same dynamically
		// computed floor, per family, so a regression in one family can't hide behind the aggregate.
		expect(dataJsonSmoke).toMatch(/for FAMILY in house-techno hip-hop-r-n-b; do/);
		expect(dataJsonSmoke).toMatch(
			/\.taxonomy\.genres \| map\(select\(\.family == \$f\)\) \| length\) >= \$expected/,
		);

		// No hardcoded choice count anywhere in this step: the previous version of this assertion
		// (`not.toMatch(/\b(201|210)\b/)`) was vacuous -- the step contained no numbers at all, so it
		// could never fail (code-review finding). It's meaningful now that the step is long enough
		// for a future edit to plausibly reintroduce a literal instead of the computed $expected.
		expect(dataJsonSmoke).not.toMatch(/\b(201|210|39|23)\b/);
	});

	it("stops the ssh-agent unconditionally at the end of the job", () => {
		const stop = findStep(steps, "Stop SSH agent");
		expect(stop).toMatch(/if:\s*always\(\)/);
		expect(stop).toMatch(/ssh-agent -k/);
	});
});
