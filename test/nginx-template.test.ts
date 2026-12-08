import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const deployDir = join(repoRoot, "deploy");
const nginxDir = join(deployDir, "nginx");

const bootstrap = readFileSync(join(nginxDir, "odyssey-bootstrap.conf.tmpl"), "utf8");
const final = readFileSync(join(nginxDir, "odyssey.conf.tmpl"), "utf8");
const templates = { bootstrap, final } as const;

// Two variables, both sourced from deploy/target.env (2026-12-02, review of PR #773): ODYSSEY_API_PORT had
// no source in the repo, so the port is now written in the template and pinned below to the scripts.
const CONTRACT_VARIABLES = ["ODYSSEY_DOMAIN", "ODYSSEY_WEB_ROOT"] as const;
type ContractVariable = (typeof CONTRACT_VARIABLES)[number];

// PORT in /etc/odyssey-music.env: the port the service listens on.
const API_PORT = "18792";

// Reads a key of the committed deploy/target.env through deploy/target.sh, the validated loader the
// renderer (deploy/provision-server.sh, TRA-878) goes through, so a value it would reject fails here too.
function targetValue(key: string): string {
	const r = spawnSync(
		"bash",
		[
			"-c",
			'set -euo pipefail; source "$1/deploy/target.sh"; deploy_target_value "$1/deploy/target.env" "$2"',
			"target-value",
			repoRoot,
			key,
		],
		{ encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
	);
	if (r.status !== 0) {
		throw new Error(`deploy/target.env does not give ${key}: ${r.stderr}`);
	}
	return r.stdout.trim();
}

// The rule the renderer applies: ODYSSEY_DOMAIN is ODYSSEY_PUBLIC_ORIGIN without "https://".
function domainOf(publicOrigin: string): string {
	return publicOrigin.replace(/^https:\/\//, "");
}

const PUBLIC_ORIGIN = targetValue("ODYSSEY_PUBLIC_ORIGIN");

// The values the server renders with, taken from the repo: made-up sample values hid that envsubst
// rendered `server_name ;` and `proxy_pass http://127.0.0.1:/;` from it (review of PR #773, 2026-12-01).
const REPO_VALUES: Record<ContractVariable, string> = {
	ODYSSEY_DOMAIN: domainOf(PUBLIC_ORIGIN),
	ODYSSEY_WEB_ROOT: targetValue("ODYSSEY_WEB_ROOT"),
};

// Written as a function so the "${" literal is not spelled out where Biome would flag it.
function placeholder(name: ContractVariable): string {
	return ["$", "{", name, "}"].join("");
}

const CONTRACT_PLACEHOLDER = new RegExp(`\\$\\{(${CONTRACT_VARIABLES.join("|")})\\}`, "g");

// Same substitution as `envsubst '${ODYSSEY_DOMAIN} ${ODYSSEY_WEB_ROOT}'`, done in plain JS so CI needs
// neither gettext nor nginx. Other `$name` stay for nginx.
function render(template: string): string {
	return template.replace(
		CONTRACT_PLACEHOLDER,
		(_match, name: string) => REPO_VALUES[name as ContractVariable],
	);
}

// Drop nginx comments so the checks below look at directives only; comments may
// legitimately mention things the config must not contain.
function stripComments(template: string): string {
	return template
		.split("\n")
		.map((line) => line.replace(/#.*$/, ""))
		.join("\n");
}

function directiveValues(template: string, directive: string): string[] {
	const pattern = new RegExp(`^\\s*${directive}\\s+([^;]+);`, "gm");
	return Array.from(stripComments(template).matchAll(pattern), (match) => (match[1] ?? "").trim());
}

const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;

describe.each(Object.entries(templates))("%s template: placeholders", (_name, template) => {
	it("contains only the two contract variables behind ${", () => {
		const occurrences = template.match(/\$\{/g) ?? [];
		const allowed = template.match(CONTRACT_PLACEHOLDER) ?? [];
		expect(occurrences.length).toBeGreaterThan(0);
		expect(allowed.length).toBe(occurrences.length);
	});

	it("has no ${ left once the two variables are substituted", () => {
		expect(render(template)).not.toContain("${");
	});
});

describe("final template: variable coverage", () => {
	it("uses each contract variable", () => {
		for (const name of CONTRACT_VARIABLES) {
			expect(final).toContain(placeholder(name));
		}
	});

	it("leaves nginx variables for nginx", () => {
		const rendered = render(final);
		expect(rendered).toContain("$host");
		expect(rendered).toContain("$request_uri");
	});
});

describe("locations", () => {
	it("serves the web root and proxies the API in the final site only", () => {
		expect(final).toContain("location /api/odyssey/");
		expect(final).toContain("location /labs/odyssey/");
		expect(bootstrap).not.toContain("location /api/odyssey/");
		expect(bootstrap).not.toContain("location /labs/odyssey/");
		expect(bootstrap).not.toContain("proxy_pass");
		expect(bootstrap).not.toContain("alias");
	});

	it("ends proxy_pass and alias with a slash", () => {
		const proxyPass = directiveValues(final, "proxy_pass");
		const alias = directiveValues(final, "alias");
		expect(proxyPass).toEqual([`http://127.0.0.1:${API_PORT}/`]);
		expect(alias).toEqual([`${placeholder("ODYSSEY_WEB_ROOT")}/`]);
		for (const value of [...proxyPass, ...alias]) {
			expect(value.endsWith("/")).toBe(true);
		}
	});

	it("does not combine try_files with alias", () => {
		expect(stripComments(final)).not.toContain("try_files");
	});
});

describe("redirects and TLS", () => {
	it("redirects port 80 to https and / to the odyssey page", () => {
		const text = stripComments(final);
		expect(text).toMatch(/return 301 https:\/\/\$host\$request_uri;/);
		expect(text).toMatch(/location = \/ \{[^}]*return 302 \/labs\/odyssey\/;/);
		expect(text).toMatch(/listen 80;/);
		expect(text).toMatch(/listen 443 ssl http2;/);
	});

	// 2026-12-08 (TRA-909): track1.ciree.studio publishes an AAAA record, but the templates only listened on
	// 0.0.0.0: `curl -6` got "Couldn't connect to server" and IPv6 clients fell back to IPv4 after a delay.
	it("listens on every port in IPv4 and IPv6 alike, in each server block", () => {
		for (const template of [bootstrap, final]) {
			const blocks = stripComments(template)
				.split(/^server \{/m)
				.slice(1);
			expect(blocks.length).toBeGreaterThan(0);
			for (const block of blocks) {
				const v4 = [...block.matchAll(/^\s*listen (\d+)( [^;]*)?;/gm)].map((m) => `${m[1]}${m[2] ?? ""}`);
				const v6 = [...block.matchAll(/^\s*listen \[::\]:(\d+)( [^;]*)?;/gm)].map(
					(m) => `${m[1]}${m[2] ?? ""}`,
				);
				expect(v4.length).toBeGreaterThan(0);
				expect(v6).toEqual(v4);
			}
		}
	});

	it("redirects /labs/odyssey without its trailing slash to the page", () => {
		// The prefix location needs the slash and alias does not add it: this was a 404 (review of PR #773).
		expect(stripComments(final)).toMatch(/location = \/labs\/odyssey \{[^}]*return 301 \/labs\/odyssey\/;/);
	});

	it("answers 404 to any other path of the https site instead of nginx's default root", () => {
		// Without it, /index.html served the stock "Welcome to nginx!" page (review of PR #773).
		const text = stripComments(final);
		const tls = text.slice(text.indexOf("listen 443"));
		expect(tls).toMatch(/location \/ \{\s*return 404;\s*\}/);
		expect(directiveValues(tls, "root")).toEqual([]);
	});

	it("allows only TLS 1.2 and 1.3", () => {
		expect(directiveValues(final, "ssl_protocols")).toEqual(["TLSv1.2 TLSv1.3"]);
	});

	it("serves the ACME challenge from the webroot on port 80 in both sites", () => {
		for (const template of [bootstrap, final]) {
			expect(stripComments(template)).toMatch(
				/location \^~ \/\.well-known\/acme-challenge\/ \{[^}]*root \/var\/www\/letsencrypt;/,
			);
		}
		expect(stripComments(bootstrap)).toMatch(/return 404;/);
	});
});

describe("forbidden content", () => {
	it("mentions no dropcliffs host or repository", () => {
		for (const template of [bootstrap, final]) {
			expect(template.toLowerCase()).not.toContain("dropcliff");
		}
	});

	it("contains no IP address other than the loopback upstream", () => {
		// The contract imposes 127.0.0.1 in proxy_pass; it is the one tolerated address.
		expect(stripComments(final).match(IPV4)).toEqual(["127.0.0.1"]);
		expect(stripComments(bootstrap).match(IPV4)).toBeNull();
		for (const template of [bootstrap, final]) {
			// The IPv6 wildcard of `listen [::]:<port>` (TRA-909) is the one bracketed address allowed.
			const withoutWildcardListens = stripComments(template).replace(/^\s*listen \[::\]:\d+[^;]*;/gm, "");
			expect(withoutWildcardListens).not.toMatch(/\[[0-9a-f:]*:[0-9a-f:]*\]/i);
		}
	});

	it("uses no port other than 80, 443 and the API port", () => {
		for (const template of [bootstrap, final]) {
			const text = stripComments(template);
			for (const match of text.matchAll(/^\s*listen\s+(?:\[::\]:)?(\d+)/gm)) {
				expect(["80", "443"]).toContain(match[1]);
			}
			// Any ":<port>" after a host must be the API port, never a variable or another literal. The listen
			// lines, checked just above, are left out: `[::]:80` is a listen address, not an upstream.
			const withoutListens = text.replace(/^\s*listen [^;]*;/gm, "");
			for (const match of withoutListens.matchAll(/[\w.\]}]:(\$\{\w+\}|\d+)/g)) {
				expect(match[1]).toBe(API_PORT);
			}
		}
		expect(stripComments(bootstrap)).toMatch(/listen 80;/);
	});
});

describe("proxy settings", () => {
	it("forwards client context and allows slow materialize calls", () => {
		const text = stripComments(final);
		expect(text).toContain("proxy_http_version 1.1;");
		expect(text).toMatch(/proxy_set_header Host \$host;/);
		expect(text).toMatch(/proxy_set_header X-Real-IP \$remote_addr;/);
		expect(text).toMatch(/proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/);
		expect(text).toMatch(/proxy_set_header X-Forwarded-Proto \$scheme;/);
		expect(text).toContain("proxy_read_timeout 180s;");
		expect(text).toContain("client_max_body_size 1m;");
		expect(text).toContain("server_tokens off;");
	});
});

// Until the switch, deploy/target.env still names the old host: what is pinned is the rule, not the value.
describe("rendering from the repo", () => {
	it("derives ODYSSEY_DOMAIN from the committed ODYSSEY_PUBLIC_ORIGIN as a bare host", () => {
		const origin = new URL(PUBLIC_ORIGIN);
		expect(origin.protocol).toBe("https:");
		expect(origin.origin).toBe(PUBLIC_ORIGIN);
		expect(REPO_VALUES.ODYSSEY_DOMAIN).toBe(origin.hostname);
		expect(REPO_VALUES.ODYSSEY_DOMAIN).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
	});

	it.each(Object.entries(templates))(
		"names the committed host in every %s server_name",
		(_name, template) => {
			const serverNames = directiveValues(render(template), "server_name");
			expect(serverNames.length).toBeGreaterThan(0);
			for (const value of serverNames) {
				expect(value).toBe(REPO_VALUES.ODYSSEY_DOMAIN);
			}
		},
	);

	it("points the final site at the certificate, web root and API port of the repo", () => {
		const rendered = render(final);
		const live = `/etc/letsencrypt/live/${REPO_VALUES.ODYSSEY_DOMAIN}`;
		expect(directiveValues(rendered, "ssl_certificate")).toEqual([`${live}/fullchain.pem`]);
		expect(directiveValues(rendered, "ssl_certificate_key")).toEqual([`${live}/privkey.pem`]);
		expect(directiveValues(rendered, "alias")).toEqual([`${REPO_VALUES.ODYSSEY_WEB_ROOT}/`]);
		expect(directiveValues(rendered, "proxy_pass")).toEqual([`http://127.0.0.1:${API_PORT}/`]);
	});
});

describe("API port", () => {
	it("is the PORT bootstrap-env.sh gives the service and the port deploy-server.sh health-checks", () => {
		const bootstrapEnv = readFileSync(join(deployDir, "bootstrap-env.sh"), "utf8");
		const deployServer = readFileSync(join(deployDir, "deploy-server.sh"), "utf8");
		expect(bootstrapEnv).toContain("/etc/odyssey-music.env");
		expect(Array.from(bootstrapEnv.matchAll(/^PORT=(\d+)$/gm), (m) => m[1])).toEqual([API_PORT]);
		expect(deployServer).toContain("EnvironmentFile=/etc/odyssey-music.env");
		const checked = Array.from(deployServer.matchAll(/127\.0\.0\.1:(\d+)/g), (m) => m[1]);
		expect(checked.length).toBeGreaterThan(0);
		expect(new Set(checked)).toEqual(new Set([API_PORT]));
		expect(directiveValues(final, "proxy_pass")).toEqual([`http://127.0.0.1:${API_PORT}/`]);
	});
});
