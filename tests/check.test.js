import { NOW, fakeFetch, noSleep } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPackages, dedupe, exitCodeFor } from "../src/check.js";

const run = (items, extra = {}) => checkPackages(items, { fetch: fakeFetch(extra.overrides), sleep: noSleep(), now: NOW, ...extra });
const one = async (ecosystem, name, extra) => (await run([{ ecosystem, name }], extra)).results[0];
const codes = (r) => r.findings.map((f) => f.code);

test("a healthy, popular package is ok", async () => {
  const r = await one("npm", "express");
  assert.equal(r.status, "ok");
  assert.deepEqual(r.findings, []);
  assert.equal(r.meta.latest, "5.3.0");
  const p = await one("pypi", "requests");
  assert.equal(p.status, "ok");
  const c = await one("composer", "monolog/monolog");
  assert.equal(c.status, "ok");
  assert.equal(c.meta.downloads.period, "month");
});

test("a missing name fails and suggests the popular one", async () => {
  const r = await one("npm", "lodahs");
  assert.equal(r.status, "fail");
  assert.deepEqual(codes(r), ["not_found"]);
  assert.equal(r.findings[0].didYouMean, "lodash");
  assert.match(r.findings[0].message, /not found on npm; the name may be invented \(do not install it\)\. Did you mean "lodash"\?/);
  const p = await one("pypi", "reqeusts");
  assert.equal(p.findings[0].didYouMean, "requests");
});

test("a name from the wrong ecosystem is explained", async () => {
  const r = await one("npm", "requests");
  assert.equal(r.status, "fail");
  assert.match(r.findings[0].message, /"requests" is a PyPI package name; check the ecosystem/);
});

test("deprecated and stale npm packages warn", async () => {
  const r = await one("npm", "left-pad");
  assert.equal(r.status, "warn");
  assert.deepEqual(codes(r), ["deprecated", "stale"]);
  assert.match(r.findings[0].message, /padStart/);
  assert.match(r.findings[1].message, /no release since 2018-04-09 \(8\.7 years ago\)/);
});

test("the stale limit is configurable", async () => {
  const r = await one("npm", "left-pad", { staleYears: 20 });
  assert.deepEqual(codes(r), ["deprecated"]);
});

test("npm security holding packages fail", async () => {
  const r = await one("npm", "crossenv");
  assert.equal(r.status, "fail");
  assert.ok(codes(r).includes("security_holding"));
  assert.ok(!codes(r).includes("stale"), "no age noise for a placeholder");
});

test("unpublished npm packages fail", async () => {
  const r = await one("npm", "gone-pkg");
  assert.equal(r.status, "fail");
  assert.ok(codes(r).includes("unpublished"));
  assert.ok(!codes(r).includes("no_release_dates"));
});

test("a brand-new look-alike fails; an older one warns; an established one passes", async () => {
  const fresh = await one("npm", "expresss");
  assert.equal(fresh.status, "fail");
  assert.deepEqual(codes(fresh), ["new_package", "typosquat_suspect"]);
  assert.equal(fresh.findings[1].level, "fail");
  assert.equal(fresh.findings[1].similarTo, "express");

  const old = await one("npm", "axois");
  assert.equal(old.status, "warn");
  assert.deepEqual(codes(old), ["typosquat_suspect"]);
  assert.deepEqual(old.meta.downloads, { period: "week", count: 12 });

  const established = await one("npm", "react-dnd");
  assert.equal(established.status, "ok");
});

test("--no-typosquat turns the name comparison off", async () => {
  const r = await one("npm", "axois", { typosquat: false });
  assert.equal(r.status, "ok");
  const nf = await one("npm", "lodahs", { typosquat: false });
  assert.equal(nf.findings[0].didYouMean, undefined);
});

test("PyPI project status: archived warns, quarantined fails, deprecated via 'state' warns", async () => {
  const a = await one("pypi", "old-archived");
  assert.equal(a.status, "warn");
  assert.deepEqual(codes(a), ["archived", "stale"]);
  assert.match(a.findings[0].message, /moved to new-thing/);
  const q = await one("pypi", "bad-quarantined");
  assert.equal(q.status, "fail");
  assert.deepEqual(codes(q), ["quarantined"]);
  const d = await one("pypi", "state-key");
  assert.deepEqual(codes(d), ["deprecated"]);
});

test("PyPI projects whose files are all yanked warn", async () => {
  const r = await one("pypi", "all-yanked");
  assert.deepEqual(codes(r), ["all_yanked"]);
});

test("Packagist abandoned packages warn with the replacement", async () => {
  const s = await one("composer", "swiftmailer/swiftmailer");
  assert.equal(s.status, "warn");
  assert.equal(s.findings[0].code, "abandoned");
  assert.equal(s.findings[0].replacement, "symfony/mailer");
  const f = await one("composer", "fzaninotto/faker");
  assert.deepEqual(codes(f), ["abandoned", "stale"]);
});

test("new packages warn even without a look-alike name", async () => {
  const r = await one("npm", "@acme/tools", { newDays: 800 });
  assert.equal(r.status, "warn");
  assert.deepEqual(codes(r), ["new_package"]);
});

test("invalid names fail without any request", async () => {
  const fetch = fakeFetch();
  const { results } = await checkPackages([{ ecosystem: "composer", name: "../../etc" }], { fetch, now: NOW });
  assert.equal(results[0].status, "fail");
  assert.equal(results[0].findings[0].code, "invalid_name");
  assert.equal(fetch.calls.length, 0);
});

test("registry problems are unknown, never ok", async () => {
  const overrides = {
    "https://registry.npmjs.org/express": () => new Response("busy", { status: 429, headers: { "retry-after": "1" } }),
    "https://pypi.org/simple/requests/": () => new Response("down", { status: 503 }),
    "https://packagist.org/packages/monolog/monolog.json": () => {
      throw new TypeError("fetch failed");
    },
  };
  const sleep = noSleep();
  const { results, summary } = await checkPackages(
    [
      { ecosystem: "npm", name: "express" },
      { ecosystem: "pypi", name: "requests" },
      { ecosystem: "composer", name: "monolog/monolog" },
    ],
    { fetch: fakeFetch(overrides), sleep, now: NOW },
  );
  assert.deepEqual(results.map((r) => r.status), ["unknown", "unknown", "unknown"]);
  assert.deepEqual(results.map((r) => r.findings[0].code), ["rate_limited", "server", "network"]);
  assert.match(results[0].findings[0].message, /^not verified: rate limited/);
  assert.equal(results[0].findings[0].httpStatus, 429);
  assert.equal(summary.unknown, 3);
  assert.equal(exitCodeFor(summary), 3);
});

test("401/403 from a registry is unknown (could be private)", async () => {
  const r = await one("npm", "@corp/secret-lib", { overrides: { "https://registry.npmjs.org/@corp%2Fsecret-lib": () => new Response("", { status: 403 }) } });
  assert.equal(r.status, "unknown");
  assert.equal(r.findings[0].code, "auth");
});

test("not found with a private source is unknown, not fail", async () => {
  const { results } = await run([{ ecosystem: "pypi", name: "acme-internal", privateHint: "the project uses a package index other than PyPI" }]);
  assert.equal(results[0].status, "unknown");
  assert.equal(results[0].findings[0].code, "not_found_private_source");
});

test("--private patterns skip lookups, by scope, glob and ecosystem", async () => {
  const fetch = fakeFetch();
  const { results, summary } = await checkPackages(
    [
      { ecosystem: "npm", name: "@acme/ui" },
      { ecosystem: "npm", name: "acme-logger" },
      { ecosystem: "composer", name: "acme/billing" },
      { ecosystem: "pypi", name: "Acme_Tools" },
      { ecosystem: "npm", name: "express" },
    ],
    { fetch, now: NOW, private: ["@acme", "npm:acme-*", "composer:acme/*", "pip:acme-tools"] },
  );
  assert.deepEqual(results.map((r) => r.status), ["skipped", "skipped", "skipped", "skipped", "ok"]);
  assert.equal(results[0].findings[0].code, "private");
  assert.equal(fetch.calls.length, 1);
  assert.equal(summary.skipped, 4);
  assert.equal(exitCodeFor(summary), 0);
});

test("a pattern for one ecosystem does not match another", async () => {
  const { results } = await run([{ ecosystem: "npm", name: "lodash-zz" }], { private: ["pypi:lodash-*"] });
  assert.notEqual(results[0].status, "skipped");
});

test("skipped items (git, path) are not looked up", async () => {
  const fetch = fakeFetch();
  const { results } = await checkPackages([{ ecosystem: "npm", name: "mylib", skip: "installed from git, not from the npm registry" }], { fetch, now: NOW });
  assert.equal(results[0].status, "skipped");
  assert.equal(fetch.calls.length, 0);
});

test("duplicates are merged and keep every source", () => {
  const d = dedupe([
    { ecosystem: "pypi", name: "Flask", source: "a" },
    { ecosystem: "pypi", name: "flask", source: "b" },
    { ecosystem: "npm", name: "flask", source: "c" },
    { ecosystem: "npm", name: "x", source: "git", skip: "git" },
    { ecosystem: "npm", name: "x", source: "reg" },
  ]);
  assert.equal(d.length, 3);
  assert.deepEqual(d[0].sources, ["a", "b"]);
  assert.equal(d[2].skip, undefined, "a registry use wins over a skipped one");
});

test("unknown ecosystems are rejected", async () => {
  await assert.rejects(() => checkPackages([{ ecosystem: "cargo", name: "serde" }]), /Unknown ecosystem/);
});

test("exit codes: fail beats unknown; strict turns warnings into failures", () => {
  assert.equal(exitCodeFor({ fail: 0, warn: 0, unknown: 0 }), 0);
  assert.equal(exitCodeFor({ fail: 0, warn: 2, unknown: 0 }), 0);
  assert.equal(exitCodeFor({ fail: 0, warn: 2, unknown: 0 }, { strict: true }), 1);
  assert.equal(exitCodeFor({ fail: 1, warn: 0, unknown: 4 }), 1);
  assert.equal(exitCodeFor({ fail: 0, warn: 0, unknown: 1 }), 3);
});

test("concurrency is respected", async () => {
  let active = 0;
  let peak = 0;
  const base = fakeFetch();
  const fetch = async (url, init) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return base(url, init);
  };
  const names = ["express", "left-pad", "crossenv", "axois", "react-dnd", "expresss"];
  await checkPackages(names.map((name) => ({ ecosystem: "npm", name })), { fetch, now: NOW, concurrency: 2 });
  assert.ok(peak <= 2, `peak ${peak}`);
});
