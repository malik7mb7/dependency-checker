import { NOW, capture, fakeAnswer, fakeFetch, noSleep } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { main, parseArgs, parseSpec } from "../src/cli.js";
import { VERSION } from "../src/version.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "src", "cli.js");

async function cli(argv, extra = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await main(argv, { stdout, stderr, fetch: fakeFetch(extra.overrides), sleep: noSleep(), now: NOW, stdin: extra.stdin });
  return { code, out: stdout.text, err: stderr.text };
}

test("version in code matches package.json", () => {
  assert.equal(VERSION, JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
});

test("--help and --version", async () => {
  const h = await cli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.out, /Usage:/);
  assert.match(h.out, /unknown is not safe/);
  const v = await cli(["-v"]);
  assert.equal(v.out, `${VERSION}\n`);
});

test("usage errors exit 2", async () => {
  for (const argv of [[], ["frobnicate"], ["check"], ["check", "express"], ["check", "-e", "cargo", "x"], ["check", "--wat"], ["scan", "a", "b"], ["check", "--json=1"], ["check", "--timeout"], ["check", "--stale-years", "abc", "npm:x"]]) {
    const r = await cli(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.ok(r.err.length > 0);
  }
});

test("--registry is validated and refuses credentials", () => {
  assert.deepEqual(parseArgs(["check", "--registry", "pip=https://mirror.test/"]).registries, { pypi: "https://mirror.test/" });
  assert.deepEqual(parseArgs(["check", "--registry=npm-downloads=http://127.0.0.1:1"]).registries, { "npm-downloads": "http://127.0.0.1:1" });
  assert.throws(() => parseArgs(["check", "--registry", "npm"]), /ecosystem>=<url>/);
  assert.throws(() => parseArgs(["check", "--registry", "npm=ftp://x"]), /http and https/);
  assert.throws(() => parseArgs(["check", "--registry", "npm=https://user:pw@x.test"]), /credentials/);
  assert.throws(() => parseArgs(["check", "--registry", "npm=not a url"]), /not a URL/);
  assert.equal(parseArgs(["check", "--concurrency", "99"]).concurrency, 10);
  assert.equal(parseArgs(["check", "-e=pip"]).ecosystem, "pypi");
  assert.deepEqual(parseArgs(["check", "--private", "pip:acme-*", "--private", "@acme"]).private, ["pip:acme-*", "@acme"]);
  assert.throws(() => parseArgs(["check", "--private", "pyp:acme-*"]), /unknown ecosystem "pyp"/);
  assert.throws(() => parseArgs(["check", "--private", "npm:"]), /needs a pattern/);
});

test("parseSpec handles prefixes and versions", () => {
  assert.deepEqual(parseSpec("npm:@types/node@22"), { ecosystem: "npm", name: "@types/node", source: "argument" });
  assert.equal(parseSpec("pip:requests==2.0").name, "requests");
  assert.equal(parseSpec("pypi:Flask[async]>=3").name, "Flask");
  assert.equal(parseSpec("packagist:monolog/monolog:^3").name, "monolog/monolog");
  assert.equal(parseSpec("express@5", "npm").name, "express");
  assert.equal(parseSpec("c:/path", "npm").name, "c:/path", "unknown prefixes are not ecosystems");
});

test("check prints a readable report and exits 1 on failure", async () => {
  const r = await cli(["check", "npm:express", "npm:lodahs", "pypi:requests", "composer:swiftmailer/swiftmailer"]);
  assert.equal(r.code, 1);
  assert.equal(
    r.out,
    [
      "dependency-checker 0.1.0: 4 packages (npm 2, PyPI 1, Packagist 1)",
      "",
      "FAIL  npm       lodahs",
      '      not found on npm; the name may be invented (do not install it). Did you mean "lodash"?',
      "WARN  composer  swiftmailer/swiftmailer",
      "      marked abandoned on Packagist; suggested replacement: symfony/mailer",
      "      no release since 2021-10-18 (5.1 years ago); it may be abandoned",
      "OK    npm       express",
      "OK    pypi      requests",
      "",
      "Result: 1 failed, 1 warning, 0 not verified, 2 ok, 0 skipped.",
      "",
    ].join("\n"),
  );
});

test("warnings exit 0, or 1 with --strict", async () => {
  assert.equal((await cli(["check", "npm:left-pad"])).code, 0);
  assert.equal((await cli(["check", "--strict", "npm:left-pad"])).code, 1);
});

test("unknown results exit 3 and say so", async () => {
  const r = await cli(["check", "-e", "npm", "express"], { overrides: { "https://registry.npmjs.org/express": () => new Response("", { status: 503 }) } });
  assert.equal(r.code, 3);
  assert.match(r.out, /UNKN  npm       express\n      not verified: registry error \(HTTP 503\)/);
  assert.match(r.out, /Not verified does not mean safe/);
});

test("--json output", async () => {
  const r = await cli(["check", "--json", "npm:expresss", "--private", "@acme", "npm:@acme/x"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.out);
  assert.equal(j.tool, "dependency-checker");
  assert.equal(j.exitCode, 1);
  assert.deepEqual(j.summary, { total: 2, ok: 0, warn: 0, fail: 1, unknown: 0, skipped: 1 });
  assert.equal(j.results[0].findings[1].code, "typosquat_suspect");
  assert.equal(j.results[0].meta.firstRelease, "2026-12-01T10:00:00.000Z");
});

test("--cmd reads install commands", async () => {
  const r = await cli(["check", "--cmd", "pip install reqeusts flask && npm i expresss"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL  npm       expresss/);
  assert.match(r.out, /FAIL  pypi      reqeusts/);
  assert.match(r.out, /OK    pypi      flask/);
  const none = await cli(["check", "--cmd", "git status"]);
  assert.equal(none.code, 3, "nothing checked is not a clean result");
  assert.match(none.out, /no install command found/);
  assert.match(none.out, /ERROR no package names were found to check/);
  const onlyFile = await cli(["check", "--cmd", "pip install -r requirements.txt"]);
  assert.equal(onlyFile.code, 3);
});

test("check - reads names from standard input", async () => {
  const r = await cli(["check", "-e", "pypi", "-"], { stdin: Readable.from(["requests\n# comment\n", "flask==3\n\n"]) });
  assert.equal(r.code, 0);
  assert.match(r.out, /2 packages \(PyPI 2\)/);
});

test("scan reports manifests, notes and broken files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "depcheck-cli-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { express: "^5", "left-pad": "1", mine: "file:../mine" } }));
    writeFileSync(join(dir, "composer.json"), "{ broken");
    const r = await cli(["scan", dir]);
    assert.equal(r.code, 3, "a broken manifest means not everything was verified");
    assert.match(r.out, /SKIP  npm       mine\n      local or workspace dependency/);
    assert.match(r.out, /ERROR composer\.json: /);
    const empty = mkdtempSync(join(tmpdir(), "depcheck-empty-"));
    const e = await cli(["scan", empty]);
    assert.equal(e.code, 2);
    rmSync(empty, { recursive: true, force: true });
    assert.equal((await cli(["scan", join(dir, "missing")])).code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end to end: the real CLI against a local fake registry", async () => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    // Map local paths back to the public URLs the fixtures are keyed by.
    const [, kind, ...rest] = req.url.split("/");
    const path = rest.join("/");
    const url = {
      npm: `https://registry.npmjs.org/${path}`,
      dl: `https://api.npmjs.org/${path}`,
      pypi: `https://pypi.org/${path}`,
      composer: `https://packagist.org/${path}`,
    }[kind];
    if (kind === "limited") {
      res.writeHead(429, { "retry-after": "0" });
      return res.end();
    }
    const a = url && fakeAnswer(url);
    res.writeHead(a ? 200 : 404, { "content-type": "application/json" });
    res.end(a ? a.body : '{"error":"Not found"}');
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = (args) =>
    new Promise((resolve) => {
      execFile(process.execPath, [CLI, ...args], { cwd: ROOT }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
    });
  try {
    const regs = ["--registry", `npm=${base}/npm`, "--registry", `npm-downloads=${base}/dl`, "--registry", `pypi=${base}/pypi`, "--registry", `composer=${base}/composer`];
    const r = await run(["check", ...regs, "--json", "npm:express", "pypi:flask", "composer:monolog/monolog", "npm:lodahs"]);
    assert.equal(r.code, 1, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.deepEqual(j.results.map((x) => `${x.name}:${x.status}`), ["express:ok", "flask:ok", "monolog/monolog:ok", "lodahs:fail"]);
    assert.ok(requests.includes("/pypi/simple/flask/"));

    const limited = await run(["check", "--registry", `npm=${base}/limited`, "--timeout", "5000", "npm:express"]);
    assert.equal(limited.code, 3);
    assert.match(limited.stdout, /rate limited by the registry \(HTTP 429\)/);
  } finally {
    server.close();
  }
});

test("library entry point exports the documented API", async () => {
  const lib = await import("../src/index.js");
  assert.deepEqual(Object.keys(lib).sort(), [
    "DEFAULTS", "DEFAULT_REGISTRIES", "ECOSYSTEMS", "VERSION", "checkPackages", "ecosystemOf",
    "exitCodeFor", "invalidReason", "normalizeName", "parseInstallCommand", "scanProject", "similarPopular",
  ]);
  const { results } = await lib.checkPackages([{ ecosystem: "npm", name: "express" }], { fetch: fakeFetch(), now: NOW });
  assert.equal(results[0].status, "ok");
});

test("inherited names as an ecosystem are usage errors, not crashes", async () => {
  const r = await cli(["check", "constructor:foo"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /add an ecosystem prefix/);
  assert.doesNotMatch(r.err, /Unexpected error|at /);
  for (const argv of [["check", "-e", "constructor", "x"], ["check", "--private", "constructor:x", "npm:a"], ["check", "--registry", "__proto__=https://mirror.test/", "npm:a"], ["check", "--registry", "constructor=https://mirror.test/", "npm:a"]]) {
    const e = await cli(argv);
    assert.equal(e.code, 2, argv.join(" "));
    assert.doesNotMatch(e.err, /Unexpected error/);
  }
});
