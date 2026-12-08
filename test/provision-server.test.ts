import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTmpDirsAfterEach, tmp } from "./helpers/pull-cache.js";

// deploy/provision-server.sh (TRA-878) never reaches a server here. The remote block runs alone behind fake nginx,
// certbot, systemctl, cloud-init and envsubst, under an injected FS_ROOT (model: PROC_ROOT in
// test/scoped-slugs-deploy-flag.test.ts); the whole script runs from a copy of deploy/ behind fake ssh-add, curl and
// ssh, which runs the command it receives, so the remote block follows the real local part.

removeTmpDirsAfterEach();

const script = readFileSync(resolve("deploy/provision-server.sh"), "utf8");
const committedKeys = readFileSync(resolve("deploy/server/authorized_keys"), "utf8");
const bootstrapTemplate = readFileSync(resolve("deploy/nginx/odyssey-bootstrap.conf.tmpl"), "utf8");
const finalTemplate = readFileSync(resolve("deploy/nginx/odyssey.conf.tmpl"), "utf8");

const DOMAIN = "track1.example.org";
const WEB_ROOT = "/srv/odyssey/web";
const EMAIL = "ops@example.org";
const SITE = "etc/nginx/sites-available/odyssey";
const ENABLED = "etc/nginx/sites-enabled";

const b64 = (text: string) => Buffer.from(text).toString("base64");
const placeholder = (name: string) => `\${${name}}`;
const render = (template: string) =>
	template
		.replaceAll(placeholder("ODYSSEY_DOMAIN"), DOMAIN)
		.replaceAll(placeholder("ODYSSEY_WEB_ROOT"), WEB_ROOT);

// A well-formed, made-up ed25519 public key: OpenSSH's length-prefixed type string, then 32 bytes of `fill`.
function fakeKey(fill: number, comment: string): string {
	const field = (bytes: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, bytes.length]), bytes]);
	const blob = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(Buffer.alloc(32, fill))]);
	return `ssh-ed25519 ${blob.toString("base64")} ${comment}`;
}
const RAPHAEL = fakeKey(1, "raphael@laptop");
const CI = fakeKey(2, "odyssey-ci-deploy");
const STRANGER = fakeKey(3, "someone@else");

// Which site the fakes see when they run: the final template is the only one with a 443 server.
const SITE_KIND = `site="$FS_ROOT/${SITE}"
if grep -qs 'listen 443' "$site"; then kind=final; else kind=bootstrap; fi`;

const FAKES: Record<string, string> = {
	nginx: `${SITE_KIND}
echo "nginx $* $kind" >>"$CALLS"
[ "\${NGINX_T_FAILS:-0}" != 1 ]`,
	// Logs its arguments shell-quoted, then leaves a certificate where the real one would.
	certbot: `${SITE_KIND}
{ printf certbot; printf ' %q' "$@"; echo " ($kind site)"; } >>"$CALLS"
while [ "$#" -gt 0 ]; do [ "$1" = -d ] && domain="$2"; shift; done
mkdir -p "$FS_ROOT/etc/letsencrypt/live/$domain"
touch "$FS_ROOT/etc/letsencrypt/live/$domain/fullchain.pem"`,
	systemctl: `echo "systemctl $*" >>"$CALLS"`,
	"cloud-init": `echo "cloud-init $*" >>"$CALLS"
exit "\${CLOUD_INIT_RC:-0}"`,
	// Substitutes only the variables named in its argument, like the real one; refuses any other list.
	envsubst: `if [ "$#" -ne 1 ] || [ "$1" != '\${ODYSSEY_DOMAIN} \${ODYSSEY_WEB_ROOT}' ]; then echo "bad: $*" >&2; exit 64; fi
text="$(cat; echo x)"
text="\${text%x}"
text="\${text//'\${ODYSSEY_DOMAIN}'/$ODYSSEY_DOMAIN}"
printf '%s' "\${text//'\${ODYSSEY_WEB_ROOT}'/$ODYSSEY_WEB_ROOT}"`,
	// Local side. The fake ssh runs the remote command it is given; stdin (the heredoc) follows.
	ssh: `echo "ssh $1" >>"$CALLS"
exec bash -c "\${@: -1}"`,
	"ssh-add": `if [ "\${AGENT_RC:-0}" = 2 ]; then echo "Could not open a connection to your authentication agent." >&2; exit 2; fi
if [ -z "\${AGENT_KEYS:-}" ]; then echo "The agent has no identities."; exit 1; fi
printf '%s\\n' "$AGENT_KEYS"`,
	curl: `echo "curl $*" >>"$CALLS"
printf '%s' "\${CURL_CODE:-302}"`,
};

type Server = { root: string; bin: string; calls: string };

// A fresh Ubuntu-like tree: nginx's two site directories with the package's `default` link, nothing else.
function newServer(): Server {
	const dir = tmp("provision-");
	const root = join(dir, "fs");
	mkdirSync(join(root, "etc/nginx/sites-available"), { recursive: true });
	mkdirSync(join(root, ENABLED), { recursive: true });
	symlinkSync("/etc/nginx/sites-available/default", join(root, ENABLED, "default"));
	const bin = join(dir, "bin");
	mkdirSync(bin);
	for (const [name, body] of Object.entries(FAKES)) {
		writeFileSync(join(bin, name), `#!/usr/bin/env bash\nset -eu\n${body}\n`);
		chmodSync(join(bin, name), 0o755);
	}
	return { root, bin, calls: join(dir, "calls.log") };
}

function result(server: Server, r: ReturnType<typeof spawnSync>) {
	const log = existsSync(server.calls) ? readFileSync(server.calls, "utf8").trim() : "";
	return { status: r.status, stderr: String(r.stderr), calls: log ? log.split("\n") : [] };
}

function baseEnv(server: Server): Record<string, string> {
	return { PATH: `${server.bin}:${process.env.PATH ?? ""}`, FS_ROOT: server.root, CALLS: server.calls };
}

/** The remote script: the quoted heredoc `<<'REMOTE'` ... `REMOTE` sent over ssh. */
function remoteBlock(): string {
	const start = script.indexOf("<<'REMOTE'\n");
	const end = script.indexOf("\nREMOTE\n", start);
	if (start === -1 || end === -1) throw new Error("REMOTE heredoc not found in provision-server.sh");
	return script.slice(start + "<<'REMOTE'\n".length, end);
}

function runRemote(server: Server, env: Record<string, string> = {}) {
	const r = spawnSync("bash", ["-c", remoteBlock()], {
		encoding: "utf8",
		env: {
			...baseEnv(server),
			ODYSSEY_DOMAIN: DOMAIN,
			ODYSSEY_WEB_ROOT: WEB_ROOT,
			TLS_EMAIL: EMAIL,
			TLS_STAGING: "0",
			AUTHORIZED_KEYS_B64: b64(committedKeys),
			BOOTSTRAP_SITE_B64: b64(bootstrapTemplate),
			FINAL_SITE_B64: b64(finalTemplate),
			...env,
		},
	});
	return result(server, r);
}

const read = (server: Server, path: string) => readFileSync(join(server.root, path), "utf8");
const mode = (server: Server, path: string) => statSync(join(server.root, path)).mode & 0o777;
const exists = (server: Server, path: string) =>
	lstatSync(join(server.root, path), { throwIfNoEntry: false }) !== undefined;

const CERTBOT = `certbot certonly --webroot -w /var/www/letsencrypt -d ${DOMAIN} -m ${EMAIL} --agree-tos --non-interactive --deploy-hook systemctl\\ reload\\ nginx`;
const FIRST_RUN = [
	"cloud-init status --wait",
	"nginx -t bootstrap",
	"systemctl reload nginx",
	`${CERTBOT} (bootstrap site)`,
	"nginx -t final",
	"systemctl reload nginx",
	"systemctl enable nginx",
];
const REPLAY = [
	"cloud-init status --wait",
	"nginx -t final",
	"systemctl reload nginx",
	"systemctl enable nginx",
];

describe("provision-server.sh remote block", () => {
	it("creates the state directories and keys, renders the bootstrap site before certbot and the final one after", () => {
		const server = newServer();
		const r = runRemote(server);
		expect(r.status, r.stderr).toBe(0);
		// The exact order pins every rule at once: bootstrap before certbot, final after, nginx -t before each reload.
		expect(r.calls).toEqual(FIRST_RUN);
		for (const dir of ["opt/odyssey-music", WEB_ROOT.slice(1), "var/www/letsencrypt"]) {
			expect(mode(server, dir), dir).toBe(0o755);
		}
		expect(mode(server, "var/lib/track1-mobile")).toBe(0o700);
		expect(mode(server, "root/.ssh/authorized_keys")).toBe(0o600);
		expect(read(server, "root/.ssh/authorized_keys")).toBe(committedKeys);
		expect(read(server, SITE)).toBe(render(finalTemplate));
		expect(readlinkSync(join(server.root, ENABLED, "odyssey"))).toBe("/etc/nginx/sites-available/odyssey");
		expect(exists(server, `${ENABLED}/default`)).toBe(false);
	});

	it("replayed with the certificate present, calls no certbot, needs no TLS_EMAIL and changes no file", () => {
		const server = newServer();
		expect(runRemote(server).status).toBe(0);
		const site = read(server, SITE);
		writeFileSync(server.calls, "");
		const r = runRemote(server, { TLS_EMAIL: "" });
		expect(r.status, r.stderr).toBe(0);
		// Not even the bootstrap site: it has no 443 server, so rendering it would cut HTTPS between two reloads.
		expect(r.calls).toEqual(REPLAY);
		expect(read(server, SITE)).toBe(site);
		expect(read(server, "root/.ssh/authorized_keys")).toBe(committedKeys);
	});

	it("with TLS_STAGING=1 adds --staging to certbot and changes nothing else", () => {
		const plain = newServer();
		const staging = newServer();
		const a = runRemote(plain);
		const b = runRemote(staging, { TLS_STAGING: "1" });
		expect(b.status, b.stderr).toBe(0);
		expect(b.calls).toEqual(
			FIRST_RUN.map((c) => (c.startsWith("certbot") ? c.replace(" (", " --staging (") : c)),
		);
		expect(b.calls.map((c) => c.replace(" --staging", ""))).toEqual(a.calls);
		expect(read(staging, SITE)).toBe(read(plain, SITE));
	});

	it("on a failing nginx -t restores the previous site, exits non-zero and reloads nothing", () => {
		const server = newServer();
		expect(runRemote(server).status).toBe(0);
		writeFileSync(join(server.root, SITE), "# previous site\n");
		writeFileSync(server.calls, "");
		const r = runRemote(server, { NGINX_T_FAILS: "1" });
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("nginx -t");
		expect(read(server, SITE)).toBe("# previous site\n");
		expect(r.calls).toContain("nginx -t final");
		expect(r.calls.filter((c) => c.includes("reload"))).toEqual([]);
	});

	it("on a failing nginx -t at the first run, puts nginx back as the package left it and asks no certificate", () => {
		const server = newServer();
		const r = runRemote(server, { NGINX_T_FAILS: "1" });
		expect(r.status).not.toBe(0);
		expect(r.calls).toEqual(["cloud-init status --wait", "nginx -t bootstrap"]);
		expect(exists(server, SITE)).toBe(false);
		expect(exists(server, `${ENABLED}/odyssey`)).toBe(false);
		expect(readlinkSync(join(server.root, ENABLED, "default"))).toBe("/etc/nginx/sites-available/default");
		// A template that cannot be rendered stops the block before anything in nginx moves.
		const fresh = newServer();
		const broken = runRemote(fresh, { BOOTSTRAP_SITE_B64: "!not base64!" });
		expect(broken.status).not.toBe(0);
		expect(broken.calls).toEqual(["cloud-init status --wait"]);
		expect(readlinkSync(join(fresh.root, ENABLED, "default"))).toBe("/etc/nginx/sites-available/default");
	});

	it("exits 2 before any change when there is no certificate yet and no TLS_EMAIL", () => {
		const server = newServer();
		const r = runRemote(server, { TLS_EMAIL: "" });
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("TLS_EMAIL");
		expect(r.calls).toEqual([]);
		expect(exists(server, "root/.ssh")).toBe(false);
	});

	it("stops before any change when cloud-init failed, and only warns when it finished degraded", () => {
		const failed = newServer();
		const r = runRemote(failed, { CLOUD_INIT_RC: "1" });
		expect(r.status).not.toBe(0);
		expect(r.calls).toEqual(["cloud-init status --wait"]);
		expect(exists(failed, "root/.ssh")).toBe(false);

		const degraded = newServer();
		const d = runRemote(degraded, { CLOUD_INIT_RC: "2" });
		expect(d.status, d.stderr).toBe(0);
		expect(d.stderr).toContain("WARN");
		expect(d.calls).toEqual(FIRST_RUN);
	});
});

// A copy of what the script reads from the repo, with an authorized_keys file chosen by the test.
function repoCopy(keys: string): string {
	const root = tmp("provision-repo-");
	const files = [
		"provision-server.sh",
		"target.sh",
		"nginx/odyssey-bootstrap.conf.tmpl",
		"nginx/odyssey.conf.tmpl",
	];
	for (const file of files) {
		mkdirSync(dirname(join(root, "deploy", file)), { recursive: true });
		copyFileSync(resolve("deploy", file), join(root, "deploy", file));
	}
	writeFileSync(
		join(root, "deploy/target.env"),
		`ODYSSEY_SSH_TARGET=root@${DOMAIN}\nODYSSEY_PUBLIC_ORIGIN=https://${DOMAIN}\nODYSSEY_WEB_ROOT=${WEB_ROOT}\n`,
	);
	mkdirSync(join(root, "deploy/server"));
	writeFileSync(join(root, "deploy/server/authorized_keys"), keys);
	return root;
}

function runScript(keys: string, env: Record<string, string> = {}, args: string[] = []) {
	const server = newServer();
	const repo = repoCopy(keys);
	const r = spawnSync("bash", [join(repo, "deploy/provision-server.sh"), ...args], {
		encoding: "utf8",
		env: {
			...baseEnv(server),
			TLS_EMAIL: EMAIL,
			ODYSSEY_TARGET_FILE: join(repo, "deploy/target.env"),
			...env,
		},
	});
	return { ...result(server, r), server };
}

const TWO_KEYS = `# header\n${RAPHAEL}\nrestrict ${CI}\n`;
const noSsh = (calls: string[]) => calls.filter((c) => c.startsWith("ssh")).length === 0;

describe("provision-server.sh lock-out guard and local part", () => {
	it.each([
		["no key of the file is loaded in the agent", { AGENT_KEYS: STRANGER }],
		["the agent holds no key", {}],
		["no agent can be reached", { AGENT_RC: "2" }],
	])("exits 2 before any ssh, saying why, when %s", (_case, env) => {
		const r = runScript(TWO_KEYS, env);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("ssh-add");
		expect(r.stderr).toContain("lock");
		expect(noSsh(r.calls)).toBe(true);
	});

	// 2026-12-08 (TRA-881): the committed file used to hold comments only and pinned this guard; it now holds the
	// two real keys, so the guard runs on a header-only copy instead.
	it("exits 2 before any ssh with a file that holds no key", () => {
		const headerOnly = committedKeys
			.split("\n")
			.filter((line) => line.startsWith("#"))
			.join("\n");
		const r = runScript(`${headerOnly}\n`, { AGENT_KEYS: RAPHAEL });
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("no public key");
		expect(noSsh(r.calls)).toBe(true);
	});

	it("commits exactly two ed25519 public keys: Raphael's and the CI deploy key (TRA-881)", () => {
		const keys = committedKeys.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"));
		expect(keys).toHaveLength(2);
		for (const key of keys) {
			expect(key).toMatch(/^ssh-ed25519 AAAA[A-Za-z0-9+/]+={0,3} \S/);
		}
		expect(keys.map((key) => key.split(" ")[2])).toEqual(["raphael-track1", "odyssey-ci-deploy"]);
		expect(committedKeys).not.toContain("PRIVATE KEY");
	});

	it("passes with one of the two keys loaded (the CI key never is), writes both keys, then gets 302", () => {
		const r = runScript(TWO_KEYS, { AGENT_KEYS: `${STRANGER}\n${RAPHAEL}` });
		expect(r.status, r.stderr).toBe(0);
		expect(read(r.server, "root/.ssh/authorized_keys")).toBe(TWO_KEYS);
		expect(mode(r.server, "root/.ssh/authorized_keys")).toBe(0o600);
		expect(r.calls[0]).toBe(`ssh root@${DOMAIN}`);
		expect(r.calls.slice(1, -1)).toEqual(FIRST_RUN);
		expect(r.calls.at(-1)).toMatch(new RegExp(`^curl .*https://${DOMAIN.replaceAll(".", "\\.")}/$`));
	});

	it("aims at deploy/target.env with --current-target; --tls-staging reaches certbot and relaxes the smoke", () => {
		const args = ["--current-target", "--tls-staging"];
		const r = runScript(TWO_KEYS, { AGENT_KEYS: RAPHAEL, ODYSSEY_TARGET_FILE: "" }, args);
		expect(r.status, r.stderr).toBe(0);
		expect(r.calls[0]).toBe(`ssh root@${DOMAIN}`);
		expect(r.calls.filter((c) => c.startsWith("certbot"))).toEqual([`${CERTBOT} --staging (bootstrap site)`]);
		expect(r.calls.at(-1)).toContain(" --insecure ");
		expect(runScript(TWO_KEYS, { AGENT_KEYS: RAPHAEL }).calls.at(-1)).not.toContain("--insecure");
	});

	it("fails when the site does not answer 302", () => {
		const r = runScript(TWO_KEYS, { AGENT_KEYS: RAPHAEL, CURL_CODE: "404" });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("404");
	});

	const badTarget = () => {
		const file = join(tmp("provision-target-"), "target.env");
		writeFileSync(file, "ODYSSEY_SSH_TARGET=root@a.example\n");
		return file;
	};
	it.each([
		["a line that is not a public key", `${RAPHAEL}\nnot a key\n`, {}, [], "line 2"],
		["a CRLF line, which sshd would not read", `${RAPHAEL}\r\n`, {}, [], "CRLF"],
		["an unknown argument", TWO_KEYS, {}, ["--staging"], "Usage"],
		["a target without ODYSSEY_PUBLIC_ORIGIN", TWO_KEYS, { ODYSSEY_TARGET_FILE: badTarget }, [], "ORIGIN"],
		["a web root with '..'", TWO_KEYS, { TARGET: () => "/srv/../root" }, [], "'..'"],
		["a malformed TLS_EMAIL", TWO_KEYS, { TLS_EMAIL: () => "ops example.org" }, [], "TLS_EMAIL"],
		// deploy/target.env names the production in service (review of PR #780, 2026-12-07).
		["no target file, no --current-target", TWO_KEYS, { ODYSSEY_TARGET_FILE: () => "" }, [], "in service"],
	])("exits 2 before any ssh on %s", (_case, keys, env: Record<string, () => string>, args, mention) => {
		const values = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v()]));
		const r = runScript(keys, { AGENT_KEYS: RAPHAEL, ...values }, args);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain(mention);
		expect(noSsh(r.calls)).toBe(true);
	});
});

describe("provision-server.sh text", () => {
	it("never lets certbot edit nginx, names no old host and holds no IP address", () => {
		expect(script).not.toMatch(/certbot[^\n]*--nginx/);
		expect(script.toLowerCase()).not.toContain("dropcliffs");
		expect(script).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
	});
});
