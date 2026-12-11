// Test helpers: a fake registry built from recorded fixtures, and a guard that
// blocks every real network request (only 127.0.0.1 is allowed, for the local fake server).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") throw new Error(`Network blocked in tests: ${u.href}`);
  return realFetch(url, init);
};

const HERE = dirname(fileURLToPath(import.meta.url));
export const NOW = new Date("2026-12-11T00:00:00Z");

export function fixture(path) {
  return JSON.parse(readFileSync(join(HERE, "fixtures", path), "utf8"));
}

export const NPM = "https://registry.npmjs.org";
export const NPM_DL = "https://api.npmjs.org/downloads/point/last-week";
export const PYPI = "https://pypi.org/simple";
export const PACKAGIST = "https://packagist.org/packages";

// Synthetic documents shaped like the real ones, for cases no real package shows safely.
const synthetic = {
  // A brand-new look-alike of "express".
  [`${NPM}/expresss`]: {
    name: "expresss",
    "dist-tags": { latest: "1.0.0" },
    time: { created: "2026-12-01T10:00:00.000Z", modified: "2026-12-01T10:00:00.000Z", "1.0.0": "2026-12-01T10:00:00.000Z" },
    versions: { "1.0.0": { name: "expresss", version: "1.0.0" } },
  },
  // An older look-alike with few downloads.
  [`${NPM}/axois`]: {
    name: "axois",
    "dist-tags": { latest: "0.0.3" },
    time: { created: "2020-03-01T00:00:00.000Z", modified: "2025-06-01T00:00:00.000Z", "0.0.3": "2025-06-01T00:00:00.000Z" },
    versions: { "0.0.3": { name: "axois", version: "0.0.3" } },
  },
  [`${NPM_DL}/axois`]: { downloads: 12, start: "2026-12-03", end: "2026-12-09", package: "axois" },
  // A similar name that is clearly established (many downloads).
  [`${NPM}/react-dnd`]: {
    name: "react-dnd",
    "dist-tags": { latest: "16.0.1" },
    time: { created: "2015-04-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", "16.0.1": "2025-11-01T00:00:00.000Z" },
    versions: { "16.0.1": { name: "react-dnd", version: "16.0.1" } },
  },
  [`${NPM_DL}/react-dnd`]: { downloads: 2_000_000, package: "react-dnd" },
  [`${NPM}/gone-pkg`]: {
    name: "gone-pkg",
    time: { created: "2019-01-01T00:00:00.000Z", modified: "2020-01-01T00:00:00.000Z", unpublished: { time: "2020-01-01T00:00:00.000Z", versions: ["1.0.0"] } },
  },
  [`${NPM}/@acme%2Ftools`]: {
    name: "@acme/tools",
    "dist-tags": { latest: "2.0.0" },
    time: { created: "2025-01-01T00:00:00.000Z", modified: "2026-10-01T00:00:00.000Z", "2.0.0": "2026-10-01T00:00:00.000Z" },
    versions: { "2.0.0": { name: "@acme/tools", version: "2.0.0" } },
  },
  [`${PYPI}/old-archived/`]: {
    meta: { "api-version": "1.4" },
    name: "old-archived",
    "project-status": { status: "archived", reason: "moved to new-thing" },
    versions: ["1.0"],
    files: [{ filename: "old_archived-1.0.tar.gz", "upload-time": "2019-05-01T00:00:00Z", yanked: false }],
  },
  [`${PYPI}/bad-quarantined/`]: {
    meta: { "api-version": "1.4" },
    name: "bad-quarantined",
    "project-status": { status: "quarantined" },
    versions: ["0.1"],
    files: [],
  },
  [`${PYPI}/all-yanked/`]: {
    meta: { "api-version": "1.4" },
    name: "all-yanked",
    "project-status": { status: "active" },
    versions: ["1.0"],
    files: [{ filename: "all_yanked-1.0.tar.gz", "upload-time": "2026-01-01T00:00:00Z", yanked: "broken build" }],
  },
  [`${PYPI}/state-key/`]: {
    meta: { "api-version": "1.4" },
    name: "state-key",
    "project-status": { state: "deprecated" },
    versions: ["1.0"],
    files: [{ filename: "state_key-1.0.tar.gz", "upload-time": "2026-06-01T00:00:00Z", yanked: false }],
  },
};

const recorded = {
  [`${NPM}/left-pad`]: "npm/left-pad.json",
  [`${NPM}/express`]: "npm/express.json",
  [`${NPM}/crossenv`]: "npm/crossenv.json",
  [`${PYPI}/requests/`]: "pypi/requests.json",
  [`${PYPI}/flask/`]: "pypi/flask.json",
  [`${PACKAGIST}/monolog/monolog.json`]: "packagist/monolog__monolog.json",
  [`${PACKAGIST}/swiftmailer/swiftmailer.json`]: "packagist/swiftmailer__swiftmailer.json",
  [`${PACKAGIST}/fzaninotto/faker.json`]: "packagist/fzaninotto__faker.json",
};

/** Look a URL up in the fake registry: { status, body, headers } or null for 404. */
export function fakeAnswer(url) {
  if (synthetic[url]) return { status: 200, body: JSON.stringify(synthetic[url]) };
  if (recorded[url]) return { status: 200, body: readFileSync(join(HERE, "fixtures", recorded[url]), "utf8") };
  return null;
}

/**
 * A fetch replacement. `overrides` maps a URL to a function (callIndex) => Response | throws,
 * for errors and rate limits. Every request is logged in `calls`.
 */
export function fakeFetch(overrides = {}) {
  const calls = [];
  const counts = {};
  const fn = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, headers: init?.headers ?? {} });
    counts[u] = (counts[u] ?? 0) + 1;
    if (overrides[u]) return overrides[u](counts[u] - 1);
    const a = fakeAnswer(u);
    if (!a) return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "content-type": "application/json" } });
    return new Response(a.body, { status: a.status, headers: { "content-type": "application/json" } });
  };
  fn.calls = calls;
  return fn;
}

export function noSleep() {
  const waits = [];
  const fn = async (ms) => {
    waits.push(ms);
  };
  fn.waits = waits;
  return fn;
}

export function capture() {
  let text = "";
  return { write: (s) => { text += s; }, get text() { return text; } };
}
