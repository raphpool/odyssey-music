import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

// TRA-898 (2026-12-07): the self-hosted Hetzner runners are gone for good (unregistered and their machine deleted on
// 2026-12-02, TRA-899), so their provisioning folder was removed and nothing may point at it any more. The name is
// assembled at run time: written out here, this test would be the one file that the absence check finds.
const removedName = ["ci", "runner"].join("-");
const removedDir = `deploy/${removedName}`;

describe(`${removedDir}/ removal`, () => {
	it("no longer exists", () => {
		expect(existsSync(removedDir)).toBe(false);
	});

	it("is cited by no tracked file outside docs/plans/", () => {
		// Same scope as `grep -rn <name> --exclude-dir=docs/plans .`, restricted to tracked files (node_modules and
		// local leftovers are not the repository). git grep exits 1 when nothing matches, 0 on a match, 2+ on an error.
		const result = spawnSync("git", ["grep", "-n", "-F", removedName, "--", ".", ":(exclude)docs/plans/"], {
			encoding: "utf8",
		});
		expect(result.status, result.stderr).not.toBeGreaterThan(1);
		expect(result.stdout).toBe("");
	});
});
