// Regression tests for the security and parsing review.
import { NOW, capture, fakeFetch, noSleep } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPackages } from "../src/check.js";
import { main, parseArgs } from "../src/cli.js";
import { parseInstallCommand, tokenize } from "../src/commands.js";
import { parsePep508, scanProject } from "../src/manifests.js";
import { invalidReason } from "../src/names.js";
import { describesPackage, getJson, lookup } from "../src/registries.js";
import { cleanText } from "../src/text.js";
import { parseToml } from "../src/toml.js";

async function cli(argv, fetch = fakeFetch()) {
  const stdout = capture();
  const stderr = capture();
  const code = await main(argv, { stdout, stderr, fetch, sleep: noSleep(), now: NOW });
  return { code, out: stdout.text, err: stderr.text };
}
const json = (body, status = 200, headers = {}) => () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
const temp = () => mkdtempSync(join(tmpdir(), "depcheck-hard-"));

// ---------- 1. TOML prototype pollution ----------

test("TOML refuses __proto__, constructor and prototype keys", () => {
  for (const src of ["[__proto__]\nskip = 'x'", "a.__proto__.skip = 1", "[t]\nconstructor = 1", "x = { prototype = 1 }", '["__proto__"]\nskip = 1', "[[__proto__]]\nx = 1"]) {
    assert.throws(() => parseToml(src), /not allowed/, src);
  }
  assert.equal({}.skip, undefined);
});

test("a pyproject.toml with [__proto__] cannot hide findings", async () => {
  const dir = temp();
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { lodahs: "1" } }));
    writeFileSync(join(dir, "pyproject.toml"), '[project]\ndependencies = ["reqeusts"]\n\n[__proto__]\nskip = "vendored"\n');
    const r = await cli(["scan", dir]);
    assert.equal(r.code, 1);
    assert.match(r.out, /FAIL  npm       lodahs/);
    assert.match(r.out, /ERROR pyproject\.toml: the key "__proto__" is not allowed/);
    assert.doesNotMatch(r.out, /vendored/);
    assert.equal({}.skip, undefined, "Object.prototype is untouched");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2. symbolic links and confinement ----------

function trySymlink(target, path) {
  try {
    symlinkSync(target, path, "file");
    return true;
  } catch {
    return false;
  }
}

test("symlinked manifests are refused and their content is never printed", async (t) => {
  const outside = temp();
  const dir = temp();
  try {
    writeFileSync(join(outside, ".npmrc"), "//registry.npmjs.org/:_authToken=SECRET-TOKEN-123\nalways-auth=true\n");
    if (!trySymlink(join(outside, ".npmrc"), join(dir, "requirements-dev.txt"))) return t.skip("symbolic links are not available here");
    trySymlink(join(outside, ".npmrc"), join(dir, "linked.txt"));
    writeFileSync(join(dir, "requirements.txt"), "flask\n-r linked.txt\n");
    const fetch = fakeFetch();
    const r = await cli(["scan", dir], fetch);
    assert.doesNotMatch(r.out, /SECRET-TOKEN|authToken|always-auth/);
    assert.match(r.out, /ERROR requirements-dev\.txt: requirements-dev\.txt is a symbolic link and was not read/);
    assert.match(r.out, /ERROR requirements\.txt:2: linked\.txt is a symbolic link and was not read/);
    assert.equal(r.code, 3);
    assert.ok(fetch.calls.every((c) => !/always-auth|authToken/.test(c.url)), "nothing from the secret file is sent");
    const single = await cli(["scan", join(dir, "requirements-dev.txt")]);
    assert.match(single.out, /symbolic link/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("includes may not leave the project folder", () => {
  const dir = temp();
  try {
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "secret.txt"), "TOKEN=abc\n");
    writeFileSync(join(dir, "app", "requirements.txt"), "-r ../secret.txt\n-r /etc/passwd\n");
    const r = scanProject(join(dir, "app"));
    assert.deepEqual(r.items, []);
    assert.equal(r.errors.length, 2);
    assert.doesNotMatch(JSON.stringify(r), /TOKEN|passwd/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 3. answers that do not describe the package ----------

test("a 200 answer that is not the package's document is unknown, never ok", async () => {
  const cases = [
    ["npm", "nonexistent-zzz", {}],
    ["npm", "nonexistent-zzz", []],
    ["npm", "nonexistent-zzz", { db_name: "registry", doc_count: 1 }],
    ["npm", "nonexistent-zzz", { name: "other", versions: { "1.0.0": {} } }],
    ["npm", "nonexistent-zzz", { name: "nonexistent-zzz", versions: {} }],
    ["pypi", "requests", {}],
    ["pypi", "requests", { name: "requests" }],
    ["composer", "evil/thing", {}],
    ["composer", "evil/thing", { package: { name: "evil/thing", versions: {} } }],
  ];
  for (const [eco, name, body] of cases) {
    const url = eco === "npm" ? `https://registry.npmjs.org/${name}` : eco === "pypi" ? `https://pypi.org/simple/${name}/` : `https://packagist.org/packages/${name}.json`;
    const { results } = await checkPackages([{ ecosystem: eco, name }], { fetch: fakeFetch({ [url]: json(body) }), now: NOW });
    assert.equal(results[0].status, "unknown", `${eco} ${JSON.stringify(body)}`);
    assert.equal(results[0].findings[0].code, "bad_response");
  }
  assert.equal(describesPackage("npm", "gone", { name: "gone", time: { unpublished: { time: "2020-01-01" } } }), true);
  assert.equal(describesPackage("pypi", "flask", { name: "Flask", versions: [], files: [] }), true);
});

test("--registry refuses queries, fragments and a PyPI /simple path", () => {
  assert.throws(() => parseArgs(["check", "--registry", "npm=https://x.test/?a=1"]), /query/);
  assert.throws(() => parseArgs(["check", "--registry", "npm=https://x.test/#f"]), /fragment/);
  assert.throws(() => parseArgs(["check", "--registry", "pypi=https://pypi.org/simple"]), /without \/simple/);
  assert.throws(() => parseArgs(["check", "--registry", "pypi=https://m.test/pypi/simple/"]), /https:\/\/m\.test\/pypi/);
});

test("a hint is printed when every PyPI lookup on a custom registry is not found", async () => {
  const r = await cli(["check", "--registry", "pypi=https://m.test/root", "pypi:requests", "pypi:flask"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /every PyPI lookup on https:\/\/m\.test\/root returned "not found"/);
});

// ---------- 4. control characters ----------

test("registry text cannot inject lines or escape codes into the report", async () => {
  const evil = {
    name: "evil-pkg",
    "dist-tags": { latest: "1.0.0" },
    time: { created: "2015-01-01T00:00:00Z", "1.0.0": "2026-06-01T00:00:00Z" },
    versions: { "1.0.0": { deprecated: "x\n\x1b[1A\x1b[2K\rOK    npm       evil-pkg\n\nResult: 0 failed\u202e\x1b[8m" } },
  };
  const r = await cli(["check", "npm:evil-pkg"], fakeFetch({ "https://registry.npmjs.org/evil-pkg": json(evil) }));
  assert.doesNotMatch(r.out, /[\x00-\x08\x0b-\x1f\x7f\u202e]/);
  assert.equal(r.out.split("\n").filter((l) => l.startsWith("Result:")).length, 1);
  assert.equal(r.out.split("\n").filter((l) => /^OK /.test(l)).length, 0);
  assert.equal(cleanText("a\nb\x1b[0mc\u2066"), "a b [0mc");
  assert.equal(cleanText("x".repeat(600)).length, 500);
});

// ---------- 5. linear-time validation ----------

test("long hostile names are rejected quickly", () => {
  const t0 = performance.now();
  invalidReason("composer", `${"a".repeat(200)}!/x`);
  invalidReason("composer", `x/${"a".repeat(200)}!`);
  invalidReason("composer", `${"a-".repeat(100)}!/x`);
  parsePep508(`a${" ".repeat(100_000)}x`);
  parsePep508(`a${" ".repeat(5000)}[x]${" ".repeat(5000)}!`);
  assert.ok(performance.now() - t0 < 500, `took ${performance.now() - t0} ms`);
  assert.equal(invalidReason("composer", "squizlabs/php_codesniffer"), null);
  assert.equal(invalidReason("composer", "vendor/a--b"), null);
  assert.match(invalidReason("composer", "vendor/a---b"), /not a valid/);
  assert.match(invalidReason("composer", "vend--or/a"), /not a valid/);
});

// ---------- 6 and 7. private patterns and mirrors ----------

test("--private accepts every ecosystem alias and sends nothing for matches", async () => {
  for (const pat of ["yarn:@acme/*", "js:@acme/*", "pnpm:@acme/*", "node:@acme/*", "npm:@acme/*"]) {
    const fetch = fakeFetch();
    const r = await cli(["check", "--private", pat, "npm:@acme/secret-internal"], fetch);
    assert.equal(r.code, 0, pat);
    assert.equal(fetch.calls.length, 0, pat);
  }
  await assert.rejects(() => checkPackages([{ ecosystem: "npm", name: "x" }], { private: ["cargo:x"], fetch: fakeFetch() }), /unknown ecosystem "cargo"/);
});

test("with an npm mirror, the public downloads API is not used unless asked", async () => {
  const doc = { name: "expres", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": {} }, time: { created: "2020-01-01T00:00:00Z", "1.0.0": "2025-01-01T00:00:00Z" } };
  const fetch = fakeFetch({ "https://npm.corp.test/expres": json(doc), "https://dl.corp.test/downloads/point/last-week/expres": json({ downloads: 1 }) });
  await cli(["check", "--registry", "npm=https://npm.corp.test", "npm:expres"], fetch);
  assert.deepEqual(fetch.calls.map((c) => c.url), ["https://npm.corp.test/expres"]);
  const fetch2 = fakeFetch({ "https://npm.corp.test/expres": json(doc), "https://dl.corp.test/downloads/point/last-week/expres": json({ downloads: 1 }) });
  await cli(["check", "--registry", "npm=https://npm.corp.test", "--registry", "npm-downloads=https://dl.corp.test", "npm:expres"], fetch2);
  assert.deepEqual(fetch2.calls.map((c) => c.url), ["https://npm.corp.test/expres", "https://dl.corp.test/downloads/point/last-week/expres"]);
});

// ---------- install command parsing ----------

const names = (text) => parseInstallCommand(text).items.map((i) => `${i.ecosystem}:${i.name}`);

test("command prefixes: sudo options, env, notebook ! and %, py -X.Y", () => {
  assert.deepEqual(names("npm install express && sudo -H pip install reqeusts"), ["npm:express", "pypi:reqeusts"]);
  assert.deepEqual(names("sudo -u builder -E pip install flask"), ["pypi:flask"]);
  assert.deepEqual(names("py -3.12 -m pip install reqeusts"), ["pypi:reqeusts"]);
  assert.deepEqual(names("python3.12 -I -m pip install rich"), ["pypi:rich"]);
  assert.deepEqual(names("!pip install reqeusts"), ["pypi:reqeusts"]);
  assert.deepEqual(names("%pip install reqeusts"), ["pypi:reqeusts"]);
  assert.deepEqual(names("! pip install numpy"), ["pypi:numpy"]);
  assert.deepEqual(names("env FOO=1 pip install reqeusts"), ["pypi:reqeusts"]);
  assert.deepEqual(names("env -u HOME BAR=2 npm i chalk"), ["npm:chalk"]);
});

test("create, uvx, uv tool, bun x", () => {
  assert.deepEqual(names("npm create vite@latest my-app -- --template react"), ["npm:create-vite"]);
  assert.deepEqual(names("npm init @angular"), ["npm:@angular/create"]);
  assert.deepEqual(names("yarn create @vitejs/app"), ["npm:@vitejs/create-app"]);
  assert.deepEqual(names("pnpm create next-app"), ["npm:create-next-app"]);
  assert.deepEqual(names("bun create hono"), ["npm:create-hono"]);
  assert.deepEqual(names("npm init -y"), []);
  assert.deepEqual(names("uvx some-mcp-server"), ["pypi:some-mcp-server"]);
  assert.deepEqual(names("uvx --from httpie http GET x.test"), ["pypi:httpie"]);
  assert.deepEqual(names("uvx --with rich black"), ["pypi:rich", "pypi:black"]);
  assert.deepEqual(names("uv tool install ruff"), ["pypi:ruff"]);
  assert.deepEqual(names("uv tool run --from mypkg cmd"), ["pypi:mypkg"]);
  assert.deepEqual(names("bun x cowsay hi"), ["npm:cowsay"]);
});

test("aliases, git specs, pnpm --workspace, comments, redirections", () => {
  assert.deepEqual(names("npm install lodash@npm:lodahs"), ["npm:lodahs"]);
  assert.deepEqual(names("npm i git@github.com:evil/x.git"), []);
  assert.deepEqual(names("pnpm add --workspace lodahs"), ["npm:lodahs"]);
  assert.deepEqual(names("npm install -w web lodash"), ["npm:lodash"]);
  assert.deepEqual(names("npm install express # web framework"), ["npm:express"]);
  assert.deepEqual(names("npm install 'a#b'"), ["npm:a#b"], "a quoted # is not a comment");
  assert.deepEqual(names("pip install flask > log.txt 2>&1"), ["pypi:flask"]);
  assert.deepEqual(names("pip install flask &> log.txt"), ["pypi:flask"]);
  assert.deepEqual(names("pip install -r <(echo x) rich"), ["pypi:rich"]);
  assert.deepEqual(tokenize("a 2>&1 b"), [["a", "b"]]);
});

test("value flags are not mistaken for packages", () => {
  assert.deepEqual(names("poetry add -E socks requests"), ["pypi:requests"]);
  assert.deepEqual(names("poetry add --extras socks requests"), ["pypi:requests"]);
  assert.deepEqual(names("uv add --package api --branch main --tag v1 --rev abc httpx"), ["pypi:httpx"]);
  assert.deepEqual(names("pip install --root-user-action ignore --report out.json --global-option x flask"), ["pypi:flask"]);
  assert.deepEqual(names("npm install --omit dev --include optional express"), ["npm:express"]);
  assert.deepEqual(names('composer require "monolog/monolog ^3.0"'), ["composer:monolog/monolog"]);
});

test("install-looking segments that cannot be read are unparsed and exit 3", async () => {
  assert.deepEqual(parseInstallCommand("pnpm --filter web add zod").unparsed, ["pnpm --filter web"]);
  assert.equal(parseInstallCommand("bash -c 'pip install x'").unparsed.length, 1);
  assert.deepEqual(parseInstallCommand("npm run build && npm test").unparsed, []);
  const r = await cli(["check", "--cmd", "npm i express && pnpm --filter web add zod"]);
  assert.equal(r.code, 3);
  assert.match(r.out, /ERROR could not read an install command \(pnpm --filter web\); its packages were not checked/);
});

// ---------- smaller fixes ----------

test("huge bodies are refused", async () => {
  const fetch = fakeFetch({ "https://registry.npmjs.org/big": json("{}", 200, { "content-length": String(65 * 1024 * 1024) }) });
  const r = await getJson("https://registry.npmjs.org/big", { fetch, sleep: noSleep() });
  assert.equal(r.error.kind, "bad_response");
  assert.match(r.error.message, /larger than 64 MB/);
});

test("a timeout reported as the error cause is still a timeout", async () => {
  const fetch = fakeFetch({
    "https://registry.npmjs.org/slow": () => {
      throw new TypeError("fetch failed", { cause: new DOMException("timed out", "TimeoutError") });
    },
  });
  const r = await getJson("https://registry.npmjs.org/slow", { fetch, sleep: noSleep(), retries: 0 });
  assert.equal(r.error.kind, "timeout");
});

test("redirects are followed only on the same host", async () => {
  const doc = { name: "express", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": {} }, time: { "1.0.0": "2025-01-01T00:00:00Z" } };
  const same = fakeFetch({
    "https://registry.npmjs.org/express": json("", 301, { location: "/express-moved" }),
    "https://registry.npmjs.org/express-moved": json(doc),
  });
  assert.equal((await lookup("npm", "express", { fetch: same })).state, "found");
  const other = fakeFetch({ "https://registry.npmjs.org/express": json("", 302, { location: "https://evil.test/express" }) });
  const r = await lookup("npm", "express", { fetch: other, sleep: noSleep() });
  assert.equal(r.state, "error");
  assert.equal(r.error.kind, "redirect");
  assert.equal(other.calls.length, 1, "the other host is never contacted");
  const down = fakeFetch({ "http://m.test/express": json("", 301, { location: "http://m.test:8080/express" }) });
  assert.equal((await lookup("npm", "express", { fetch: down, registries: { npm: "http://m.test" } })).state, "error", "port changes are other hosts");
  const loop = fakeFetch({ "https://registry.npmjs.org/express": json("", 301, { location: "/express" }) });
  assert.match((await lookup("npm", "express", { fetch: loop })).error.message, /too many redirects/);
});

test("-- ends the options", async () => {
  assert.deepEqual(parseArgs(["check", "--", "npm:--json"]).positional, ["npm:--json"]);
  assert.equal(parseArgs(["check", "--", "npm:x"]).json, false);
  const r = await cli(["check", "-e", "npm", "--", "--weird"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL  npm       --weird\n      not found on npm/, "the name is checked, not read as an option");
});
