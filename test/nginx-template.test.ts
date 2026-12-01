import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const nginxDir = join(here, "..", "deploy", "nginx");

const bootstrap = readFileSync(join(nginxDir, "odyssey-bootstrap.conf.tmpl"), "utf8");
const final = readFileSync(join(nginxDir, "odyssey.conf.tmpl"), "utf8");
const templates = { bootstrap, final } as const;

const CONTRACT_VARIABLES = ["ODYSSEY_DOMAIN", "ODYSSEY_WEB_ROOT", "ODYSSEY_API_PORT"] as const;
type ContractVariable = (typeof CONTRACT_VARIABLES)[number];

// Same substitution as `envsubst '${ODYSSEY_DOMAIN} ${ODYSSEY_WEB_ROOT} ${ODYSSEY_API_PORT}'`,
// done in plain JS so CI needs neither gettext nor nginx. Other `$name` stay for nginx.
const SAMPLE_VALUES: Record<ContractVariable, string> = {
	ODYSSEY_DOMAIN: "odyssey.example.test",
	ODYSSEY_WEB_ROOT: "/srv/odyssey/web",
	ODYSSEY_API_PORT: "4242",
};

// Written as a function so the "${" literal is not spelled out where Biome would flag it.
function placeholder(name: ContractVariable): string {
	return ["$", "{", name, "}"].join("");
}

const CONTRACT_PLACEHOLDER = new RegExp(`\\$\\{(${CONTRACT_VARIABLES.join("|")})\\}`, "g");

function render(template: string): string {
	return template.replace(
		CONTRACT_PLACEHOLDER,
		(_match, name: string) => SAMPLE_VALUES[name as ContractVariable],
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
	it("contains only the three contract variables behind ${", () => {
		const occurrences = template.match(/\$\{/g) ?? [];
		const allowed = template.match(CONTRACT_PLACEHOLDER) ?? [];
		expect(occurrences.length).toBeGreaterThan(0);
		expect(allowed.length).toBe(occurrences.length);
	});

	it("has no ${ left once the three variables are substituted", () => {
		expect(render(template)).not.toContain("${");
	});
});

describe("final template: variable coverage", () => {
	it("uses each of the three variables", () => {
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
		expect(proxyPass).toEqual([`http://127.0.0.1:${placeholder("ODYSSEY_API_PORT")}/`]);
		expect(alias).toEqual([`${placeholder("ODYSSEY_WEB_ROOT")}/`]);
		for (const value of [...proxyPass, ...alias]) {
			expect(value.endsWith("/")).toBe(true);
		}
		expect(render(final)).toMatch(/proxy_pass http:\/\/127\.0\.0\.1:4242\/;/);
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
			expect(stripComments(template)).not.toMatch(/\[[0-9a-f:]*:[0-9a-f:]*\]/i);
		}
	});

	it("uses no port other than 80, 443 and the API port variable", () => {
		for (const template of [bootstrap, final]) {
			const text = stripComments(template);
			for (const match of text.matchAll(/^\s*listen\s+(\d+)/gm)) {
				expect(["80", "443"]).toContain(match[1]);
			}
			// Any ":<port>" after a host must be the API port variable, never a literal.
			for (const match of text.matchAll(/[\w.\]}]:(\$\{\w+\}|\d+)/g)) {
				expect(match[1]).toBe(placeholder("ODYSSEY_API_PORT"));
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
