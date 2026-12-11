import { fakeFetch, fixture, noSleep } from "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_USER_AGENT, getJson, lookup, npmWeeklyDownloads, parseNpm, parsePackagist, parsePypi, retryAfterMs } from "../src/registries.js";

test("parseNpm reads a deprecated package and uses release times, not 'modified'", () => {
  const m = parseNpm(fixture("npm/left-pad.json"));
  assert.equal(m.latest, "1.3.0");
  assert.equal(m.deprecated, "use String.prototype.padStart()");
  assert.equal(m.lastReleaseAt.toISOString(), "2018-04-09T01:10:45.796Z");
  assert.equal(m.createdAt.toISOString(), "2014-03-14T09:09:20.762Z");
  assert.equal(m.securityHolding, false);
});

test("parseNpm spots npm security holding packages", () => {
  const m = parseNpm(fixture("npm/crossenv.json"));
  assert.equal(m.securityHolding, true);
  assert.equal(m.latest, "0.0.2-security");
});

test("parseNpm handles unpublished and empty documents", () => {
  const m = parseNpm({ name: "x", time: { created: "2019-01-01T00:00:00Z", unpublished: { time: "2020-01-01T00:00:00Z" } } });
  assert.equal(m.unpublished, true);
  assert.equal(m.versionsCount, 0);
  const e = parseNpm({});
  assert.equal(e.latest, null);
  assert.equal(e.lastReleaseAt, null);
  assert.equal(parseNpm({ "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { deprecated: "" } } }).deprecated, null, "empty string means not deprecated");
});

test("parsePypi reads the Simple API with project status", () => {
  const m = parsePypi(fixture("pypi/requests.json"));
  assert.equal(m.status, "active");
  assert.equal(m.latest, "2.34.2");
  assert.equal(m.createdAt.toISOString(), "2011-02-14T08:49:42.641Z");
  assert.ok(m.lastReleaseAt > new Date("2026-01-01"));
  assert.equal(m.allYanked, false);
  assert.equal(parsePypi({ "project-status": { state: "Archived" }, files: [] }).status, "archived", "accepts the 'state' key from the PEP text");
  assert.equal(parsePypi({ files: [{ yanked: "bad" }, { yanked: true }] }).allYanked, true);
  assert.equal(parsePypi({ files: [{ yanked: "bad" }, { yanked: false }] }).allYanked, false);
});

test("parsePackagist reads abandoned flags and skips dev branches for dates", () => {
  const faker = parsePackagist(fixture("packagist/fzaninotto__faker.json"));
  assert.equal(faker.abandoned, true);
  assert.equal(faker.latest, "v1.9.2");
  assert.equal(faker.lastReleaseAt.toISOString(), "2020-12-11T09:56:16.000Z");
  const swift = parsePackagist(fixture("packagist/swiftmailer__swiftmailer.json"));
  assert.equal(swift.abandoned, "symfony/mailer");
  const mono = parsePackagist(fixture("packagist/monolog__monolog.json"));
  assert.equal(mono.abandoned, null);
  assert.deepEqual(mono.downloads.period, "month");
  assert.ok(mono.downloads.count > 1_000_000);
});

test("lookup builds the right URLs and sends a User-Agent", async () => {
  const fetch = fakeFetch();
  assert.equal((await lookup("npm", "express", { fetch })).state, "found");
  assert.equal((await lookup("pypi", "Flask", { fetch })).state, "found", "PyPI names are normalized");
  assert.equal((await lookup("composer", "Monolog/Monolog", { fetch })).state, "found");
  assert.equal((await lookup("npm", "@acme/tools", { fetch })).state, "found", "scoped names are encoded as @scope%2Fname");
  assert.equal((await lookup("npm", "nope-nope", { fetch })).state, "not_found");
  assert.equal(fetch.calls[1].url, "https://pypi.org/simple/flask/");
  assert.equal(fetch.calls[1].headers.accept, "application/vnd.pypi.simple.v1+json");
  assert.equal(fetch.calls[0].headers["user-agent"], DEFAULT_USER_AGENT);
  assert.equal(fetch.calls[3].url, "https://registry.npmjs.org/@acme%2Ftools");
});

test("lookup honours registry overrides and trims trailing slashes", async () => {
  const doc = { name: "express", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": {} }, time: { "1.0.0": "2025-01-01T00:00:00Z" } };
  const fetch = fakeFetch({ "https://mirror.example/express": () => new Response(JSON.stringify(doc), { status: 200 }) });
  const r = await lookup("npm", "express", { fetch, registries: { npm: "https://mirror.example/" } });
  assert.equal(r.state, "found");
  assert.equal(fetch.calls[0].url, "https://mirror.example/express");
});

test("retryAfterMs reads seconds and dates, and caps the wait", () => {
  assert.equal(retryAfterMs("2"), 2000);
  assert.equal(retryAfterMs("9999"), 30_000);
  assert.equal(retryAfterMs(null), null);
  assert.equal(retryAfterMs("soon"), null);
  const now = Date.parse("2026-12-11T00:00:00Z");
  assert.equal(retryAfterMs("Fri, 11 Dec 2026 00:00:05 GMT", now), 5000);
  assert.equal(retryAfterMs("Fri, 11 Dec 2026 00:00:00 GMT", now + 10_000), 0);
});

test("getJson retries 429 with Retry-After and then reports rate_limited", async () => {
  const url = "https://registry.npmjs.org/busy";
  const fetch = fakeFetch({ [url]: () => new Response("slow down", { status: 429, headers: { "retry-after": "3" } }) });
  const sleep = noSleep();
  const r = await getJson(url, { fetch, sleep, retries: 2 });
  assert.equal(r.error.kind, "rate_limited");
  assert.equal(r.error.status, 429);
  assert.equal(fetch.calls.length, 3);
  assert.deepEqual(sleep.waits, [3000, 3000]);
});

test("getJson recovers when a retry succeeds", async () => {
  const url = "https://pypi.org/simple/flaky/";
  const fetch = fakeFetch({
    [url]: (n) => (n === 0 ? new Response("oops", { status: 503 }) : new Response(JSON.stringify({ name: "flaky", files: [] }), { status: 200 })),
  });
  const sleep = noSleep();
  const r = await getJson(url, { fetch, sleep });
  assert.equal(r.ok, true);
  assert.deepEqual(sleep.waits, [1000]);
});

test("getJson classifies network errors, timeouts, auth, odd statuses and bad JSON", async () => {
  const sleep = noSleep();
  const base = "https://registry.npmjs.org/";
  const fetch = fakeFetch({
    [`${base}net`]: () => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    },
    [`${base}slow`]: () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    [`${base}secret`]: () => new Response("no", { status: 401 }),
    [`${base}teapot`]: () => new Response("?", { status: 418 }),
    [`${base}html`]: () => new Response("<html>", { status: 200 }),
    [`${base}gone`]: () => new Response("", { status: 410 }),
  });
  const ctx = { fetch, sleep, retries: 1 };
  const net = await getJson(`${base}net`, ctx);
  assert.equal(net.error.kind, "network");
  assert.match(net.error.message, /ENOTFOUND/);
  assert.equal((await getJson(`${base}slow`, ctx)).error.kind, "timeout");
  assert.equal((await getJson(`${base}secret`, ctx)).error.kind, "auth");
  assert.equal((await getJson(`${base}teapot`, ctx)).error.kind, "http");
  assert.equal((await getJson(`${base}html`, ctx)).error.kind, "bad_response");
  assert.equal((await getJson(`${base}gone`, ctx)).notFound, true);
  assert.equal(fetch.calls.filter((c) => c.url === `${base}secret`).length, 1, "auth errors are not retried");
  assert.equal(fetch.calls.filter((c) => c.url === `${base}net`).length, 2, "network errors are retried");
});

test("lookup reports an error for a JSON answer that is not an object", async () => {
  const fetch = fakeFetch({ "https://registry.npmjs.org/weird": () => new Response("null", { status: 200 }) });
  const r = await lookup("npm", "weird", { fetch });
  assert.equal(r.state, "error");
  assert.equal(r.error.kind, "bad_response");
});

test("npmWeeklyDownloads returns null on any problem", async () => {
  const fetch = fakeFetch();
  assert.deepEqual(await npmWeeklyDownloads("axois", { fetch }), { period: "week", count: 12 });
  assert.equal(await npmWeeklyDownloads("unknown-zzz", { fetch }), null);
});

test("a real prerelease tagged -security is not a security placeholder", () => {
  const doc = (latest, description) => ({ name: "x", description, "dist-tags": { latest }, versions: { [latest]: {} }, time: { created: "2020-01-01T00:00:00Z", [latest]: "2020-01-01T00:00:00Z" } });
  assert.equal(parseNpm(doc("2.0.0-security", "A web framework")).securityHolding, false);
  assert.equal(parseNpm(doc("1.4.0-security.1", "A web framework")).securityHolding, false);
  assert.equal(parseNpm(doc("0.0.1-security", undefined)).securityHolding, true);
  assert.equal(parseNpm(doc("0.0.3-security", "")).securityHolding, true);
  assert.equal(parseNpm(doc("1.0.0", "security holding package")).securityHolding, true);
});
