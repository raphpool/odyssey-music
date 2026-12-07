import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// TRA-876: deploy/server/cloud-init.yaml is read as text and checked with regexes. No YAML parser is added
// (same approach as review-gate-workflow.test.ts and ci-integrity-job.test.ts). The real proof that the file
// brings a server up is `cloud-init status --wait` returning `done` on a freshly created host (TRA-881).
const raw = readFileSync("deploy/server/cloud-init.yaml", "utf8").replaceAll("\r\n", "\n");
const ci = readFileSync(".github/workflows/ci.yml", "utf8").replaceAll("\r\n", "\n");

/** The file without comment-only lines: what cloud-init actually reads (the #cloud-config header is kept). */
const code = raw
	.split("\n")
	.filter((line) => !/^\s*#(?!cloud-config)/.test(line))
	.join("\n");

/** The indented lines under a top-level `key:` (up to the next top-level key), trimmed. */
function block(key: string): string[] {
	const lines = code.split("\n");
	const start = lines.indexOf(`${key}:`);
	if (start === -1) throw new Error(`top-level key "${key}" not found in cloud-init.yaml`);
	const body: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.trim() !== "" && !/^\s/.test(line)) break;
		if (line.trim() !== "") body.push(line.trim());
	}
	return body;
}

/** The single Node major every setup-node step of ci.yml agrees on. */
function ciNodeMajor(): string {
	const majors = new Set([...ci.matchAll(/node-version:\s*["']?(\d+)/g)].map((match) => match[1] ?? ""));
	if (majors.size !== 1) throw new Error(`ci.yml must use one Node major, found: ${[...majors].join(", ")}`);
	return [...majors][0] ?? "";
}

const listItems = (key: string): string[] => block(key).map((line) => line.replace(/^-\s*/, ""));
const runcmd = listItems("runcmd");
const ufwRules = runcmd.filter((command) => /^ufw\b/.test(command));

describe("deploy/server/cloud-init.yaml", () => {
	it("starts with the #cloud-config header", () => {
		expect(raw.startsWith("#cloud-config\n")).toBe(true);
	});

	it("declares the base keys and no user", () => {
		expect(code).toMatch(/^package_update: true$/m);
		expect(code).toMatch(/^package_upgrade: true$/m);
		expect(code).toMatch(/^ssh_pwauth: false$/m);
		expect(code).toMatch(/^timezone: Etc\/UTC$/m);
		// Hetzner injects the chosen SSH key into root's authorized_keys: nothing to declare here.
		expect(code).not.toMatch(/^users:/m);
	});

	it("installs exactly the expected packages", () => {
		expect([...listItems("packages")].sort()).toEqual(
			[
				"nginx",
				"certbot",
				"rsync",
				"git",
				"curl",
				"jq",
				"ufw",
				"unattended-upgrades",
				"gettext-base",
				"ca-certificates",
				"nodejs",
			].sort(),
		);
	});

	it("gets nodejs from the NodeSource apt repository of the Node major used by ci.yml", () => {
		const major = ciNodeMajor();
		const apt = block("apt").join("\n");
		expect(apt).toMatch(new RegExp(`https://deb\\.nodesource\\.com/node_${major}\\.x nodistro main\\b`));
		expect(code).toContain("https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key");
		// The key is fetched by cloud-init itself and the repo is trusted through signed-by, never piped to a shell.
		expect(apt).toMatch(/signed-by=\/etc\/apt\/keyrings\/[\w.-]+\.asc/);
		expect(code).not.toMatch(/\|\s*(sudo\s+)?(ba)?sh\b/);
		expect(code).not.toMatch(/nodesource\.com\/setup/);
	});

	it("opens exactly 22, 80 and 443 over tcp in ufw", () => {
		const allows = ufwRules.filter((rule) => /^ufw\s+allow\b/.test(rule));
		expect(allows).toEqual(["ufw allow 22/tcp", "ufw allow 80/tcp", "ufw allow 443/tcp"]);
		expect(ufwRules).toContain("ufw default deny incoming");
		expect(ufwRules).toContain("ufw default allow outgoing");
		// ufw is enabled last, once the defaults and every rule are in place; nothing else touches it.
		expect(ufwRules.at(-1)).toBe("ufw --force enable");
		expect(ufwRules).toHaveLength(6);
		// No other command may change the firewall (iptables, nft, `sh -c "ufw ..."`).
		const otherFirewallLines = runcmd.filter(
			(command) => /\b(ufw|iptables|nft|firewall-cmd)\b/.test(command) && !ufwRules.includes(command),
		);
		expect(otherFirewallLines).toEqual([]);
		expect(ufwRules.indexOf("ufw default deny incoming")).toBeLessThan(ufwRules.indexOf("ufw allow 22/tcp"));
	});

	it("creates a 2 GiB swap file and enables nginx", () => {
		const swap = runcmd.find((command) => command.includes("fallocate")) ?? "";
		expect(swap, "swap command missing from runcmd").not.toBe("");
		expect(swap).toMatch(/fallocate -l 2G \/swapfile/);
		expect(swap).toMatch(/chmod 600 \/swapfile/);
		expect(swap).toMatch(/mkswap \/swapfile/);
		expect(swap).toMatch(/swapon \/swapfile/);
		expect(swap).toMatch(/\/swapfile none swap sw 0 0' >> \/etc\/fstab/);
		expect(runcmd).toContain("systemctl enable --now nginx");
	});

	it("fails the boot when nodejs is not on the CI major", () => {
		// apt only warns when the NodeSource repo is unreachable and falls back to Ubuntu's own, older nodejs.
		expect(runcmd).toContain(`node --version | grep -q '^v${ciNodeMajor()}\\.'`);
	});

	it("contains no secret, no key, no account name and no IP address", () => {
		expect(raw).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
		expect(raw).not.toMatch(/ssh-(ed25519|rsa)\b|ecdsa-sha2/);
		expect(raw).not.toMatch(/passw(or)?d|chpasswd/i);
		expect(raw).not.toMatch(/dropcliffs/i);
		expect(raw).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
		expect(raw).not.toMatch(/\b[0-9a-f]{0,4}(:[0-9a-f]{0,4}){4,7}\b/i);
	});
});
