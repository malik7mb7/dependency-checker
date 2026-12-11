// Read-only metadata lookups for npm, PyPI and Packagist.
// Only JSON metadata is requested. Nothing is downloaded, installed or run.

import { normalizeName } from "./names.js";
import { VERSION } from "./version.js";

export const DEFAULT_REGISTRIES = {
  npm: "https://registry.npmjs.org",
  "npm-downloads": "https://api.npmjs.org",
  pypi: "https://pypi.org",
  composer: "https://packagist.org",
};

export const DEFAULT_USER_AGENT = `dependency-checker/${VERSION} (+https://github.com/malik7mb7/dependency-checker)`;

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_WAIT_MS = 30_000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Seconds or HTTP-date from a Retry-After header, in milliseconds (capped). */
export function retryAfterMs(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) return Math.min(Number(s) * 1000, MAX_WAIT_MS);
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return Math.min(Math.max(t - now, 0), MAX_WAIT_MS);
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function isTimeout(err) {
  return [err?.name, err?.cause?.name].some((n) => n === "TimeoutError" || n === "AbortError");
}

class BodyTooLarge extends Error {}

/** Read the body as text, stopping at MAX_BODY_BYTES. */
async function readBody(res) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await discard(res);
    throw new BodyTooLarge();
  }
  if (!res.body?.getReader) return await res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/**
 * One request that follows at most MAX_REDIRECTS redirects, and only to the same host and
 * port (an upgrade from http to https on the default port is allowed). Returns { res } or { error }.
 */
async function request(url, ctx, accept, signal) {
  const fetchFn = ctx.fetch ?? globalThis.fetch;
  const first = new URL(url);
  let current = url;
  for (let hop = 0; ; hop++) {
    const res = await fetchFn(current, {
      method: "GET",
      headers: { accept, "user-agent": ctx.userAgent ?? DEFAULT_USER_AGENT },
      redirect: "manual",
      signal,
    });
    const location = res.status >= 300 && res.status < 400 ? res.headers?.get?.("location") : null;
    if (!location) return { res };
    await discard(res);
    if (hop >= MAX_REDIRECTS) return { error: { kind: "redirect", status: res.status, message: "too many redirects" } };
    let next;
    try {
      next = new URL(location, current);
    } catch {
      return { error: { kind: "redirect", status: res.status, message: "the registry sent a broken redirect" } };
    }
    const same = next.protocol === first.protocol && next.host === first.host;
    const upgrade = first.protocol === "http:" && next.protocol === "https:" && next.hostname === first.hostname && next.port === "";
    if (!same && !upgrade) {
      return { error: { kind: "redirect", status: res.status, message: `the registry redirected to another host or protocol (${next.protocol}//${next.host}); not followed` } };
    }
    current = next.href;
  }
}

/**
 * GET a JSON document. Resolves to one of:
 *   { ok: true, status, json }
 *   { notFound: true, status }
 *   { error: { kind, status?, message } }
 *     kind: rate_limited | server | auth | http | redirect | timeout | network | bad_response
 * Network errors, timeouts, 429, 500, 502, 503 and 504 are retried; nothing else is.
 */
export async function getJson(url, ctx, accept = "application/json") {
  const sleep = ctx.sleep ?? defaultSleep;
  const retries = ctx.retries ?? 2;
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const signal = AbortSignal.timeout(ctx.timeout ?? 15_000);
    let wait = 1000 * 2 ** attempt;
    try {
      const r = await request(url, ctx, accept, signal);
      if (r.error) return r;
      const { res } = r;
      const status = res.status;
      if (status === 404 || status === 410) {
        await discard(res);
        return { notFound: true, status };
      }
      if (RETRY_STATUSES.has(status)) {
        await discard(res);
        const kind = status === 429 ? "rate_limited" : "server";
        last = { error: { kind, status, message: status === 429 ? "rate limited by the registry (HTTP 429)" : `registry error (HTTP ${status})` } };
        wait = retryAfterMs(res.headers?.get?.("retry-after")) ?? wait;
      } else if (status === 401 || status === 403) {
        await discard(res);
        return { error: { kind: "auth", status, message: `the registry refused access (HTTP ${status}); this may be a private package or a blocked client` } };
      } else if (status < 200 || status >= 300) {
        await discard(res);
        return { error: { kind: "http", status, message: `unexpected HTTP ${status}` } };
      } else {
        let text;
        try {
          text = await readBody(res);
        } catch (err) {
          if (err instanceof BodyTooLarge) return { error: { kind: "bad_response", status, message: "the registry answer is larger than 64 MB" } };
          throw err;
        }
        try {
          return { ok: true, status, json: JSON.parse(text) };
        } catch {
          return { error: { kind: "bad_response", status, message: "the registry answer was not valid JSON" } };
        }
      }
    } catch (err) {
      const timeout = isTimeout(err);
      last = { error: { kind: timeout ? "timeout" : "network", message: timeout ? "no answer before the timeout" : `network error: ${err?.cause?.code ?? err?.message ?? err}` } };
    }
    if (attempt < retries) await sleep(wait);
  }
  return last;
}

async function discard(res) {
  try {
    await res.body?.cancel?.();
  } catch {
    /* ignore */
  }
}

function base(ctx, key) {
  return String(ctx.registries?.[key] ?? DEFAULT_REGISTRIES[key]).replace(/\/+$/, "");
}

function toDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function minMax(dates) {
  const ok = dates.filter(Boolean).sort((a, b) => a - b);
  return { first: ok[0] ?? null, last: ok[ok.length - 1] ?? null };
}

function npmPath(name) {
  return encodeURIComponent(name).replace(/^%40/, "@");
}

/** Parse a full npm packument. Exported for tests. */
export function parseNpm(doc) {
  const versions = doc && typeof doc.versions === "object" && doc.versions ? doc.versions : {};
  const time = doc && typeof doc.time === "object" && doc.time ? doc.time : {};
  const versionKeys = Object.keys(versions);
  const unpublished = versionKeys.length === 0 && Boolean(time.unpublished);
  const latest = doc?.["dist-tags"]?.latest ?? versionKeys[versionKeys.length - 1] ?? null;
  const releaseDates = Object.entries(time)
    .filter(([k]) => k !== "created" && k !== "modified" && k !== "unpublished")
    .map(([, v]) => toDate(v));
  const { first, last } = minMax(releaseDates);
  const deprecated = latest && typeof versions[latest]?.deprecated === "string" && versions[latest].deprecated.trim() !== ""
    ? versions[latest].deprecated.trim()
    : null;
  return {
    name: doc?.name ?? null,
    latest,
    versionsCount: versionKeys.length,
    createdAt: toDate(time.created) ?? first,
    lastReleaseAt: last,
    deprecated,
    // npm's placeholders are 0.0.x-security; a real package may publish a prerelease such as 2.0.0-security.
    securityHolding: (latest != null && /^0\.0\.\d+-security$/.test(latest)) || doc?.description === "security holding package",
    unpublished,
  };
}

/** Parse a PyPI Simple API (JSON, PEP 691/700/792) project page. Exported for tests. */
export function parsePypi(doc) {
  const files = Array.isArray(doc?.files) ? doc.files : [];
  const versions = Array.isArray(doc?.versions) ? doc.versions : [];
  const ps = doc?.["project-status"] ?? {};
  const status = String(ps.status ?? ps.state ?? "active").toLowerCase();
  const { first, last } = minMax(files.map((f) => toDate(f?.["upload-time"])));
  return {
    name: doc?.name ?? null,
    latest: versions[versions.length - 1] ?? null,
    versionsCount: versions.length,
    filesCount: files.length,
    createdAt: first,
    lastReleaseAt: last,
    hasUploadTimes: files.some((f) => f?.["upload-time"]),
    status,
    statusReason: typeof ps.reason === "string" && ps.reason.trim() ? ps.reason.trim() : null,
    allYanked: files.length > 0 && files.every((f) => f?.yanked !== false && f?.yanked != null),
  };
}

/** Parse a Packagist package document. Exported for tests. */
export function parsePackagist(doc) {
  const p = doc?.package ?? {};
  const versions = p.versions && typeof p.versions === "object" ? p.versions : {};
  const keys = Object.keys(versions);
  const stable = keys.filter((v) => !v.startsWith("dev-") && !v.endsWith("-dev"));
  const pick = stable.length > 0 ? stable : keys;
  const { first, last } = minMax(pick.map((v) => toDate(versions[v]?.time)));
  let abandoned = null;
  if (p.abandoned === true) abandoned = true;
  else if (typeof p.abandoned === "string" && p.abandoned.trim() !== "") abandoned = p.abandoned.trim();
  const monthly = Number(p.downloads?.monthly);
  return {
    name: p.name ?? null,
    latest: stable[0] ?? null,
    versionsCount: stable.length,
    createdAt: toDate(p.time) ?? first,
    lastReleaseAt: last,
    abandoned,
    downloads: Number.isFinite(monthly) ? { period: "month", count: monthly } : null,
  };
}

/**
 * Look a package up. Resolves to
 *   { state: "found", meta } | { state: "not_found" } | { state: "error", error }
 */
export async function lookup(ecosystem, name, ctx = {}) {
  const n = normalizeName(ecosystem, name);
  let url;
  let accept = "application/json";
  if (ecosystem === "npm") url = `${base(ctx, "npm")}/${npmPath(n)}`;
  else if (ecosystem === "pypi") {
    url = `${base(ctx, "pypi")}/simple/${encodeURIComponent(n)}/`;
    accept = "application/vnd.pypi.simple.v1+json";
  } else if (ecosystem === "composer") {
    const [vendor, pkg] = n.split("/");
    url = `${base(ctx, "composer")}/packages/${encodeURIComponent(vendor)}/${encodeURIComponent(pkg)}.json`;
  } else return { state: "error", error: { kind: "usage", message: `unknown ecosystem ${ecosystem}` } };

  const r = await getJson(url, ctx, accept);
  if (r.notFound) return { state: "not_found", url };
  if (r.error) return { state: "error", error: r.error, url };
  if (!describesPackage(ecosystem, n, r.json)) {
    return { state: "error", url, error: { kind: "bad_response", message: "the registry answer does not describe this package (wrong name, no versions, or an unexpected document)" } };
  }
  try {
    const meta = ecosystem === "npm" ? parseNpm(r.json) : ecosystem === "pypi" ? parsePypi(r.json) : parsePackagist(r.json);
    return { state: "found", meta, url };
  } catch (err) {
    return { state: "error", url, error: { kind: "bad_response", message: `could not read the registry answer: ${err.message}` } };
  }
}

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * A 200 answer only counts when it is the document for the requested name and lists at
 * least one version (or, on npm, says the package was unpublished). Anything else, such as
 * {} or a registry's root document, is treated as an error, never as "found".
 */
export function describesPackage(ecosystem, name, doc) {
  if (!isObject(doc)) return false;
  if (ecosystem === "npm") {
    if (doc.name !== name) return false;
    const versions = isObject(doc.versions) ? Object.keys(doc.versions).length : 0;
    return versions > 0 || isObject(doc.time?.unpublished);
  }
  if (ecosystem === "pypi") {
    if (typeof doc.name !== "string" || normalizeName("pypi", doc.name) !== name) return false;
    return Array.isArray(doc.versions) && Array.isArray(doc.files);
  }
  if (ecosystem === "composer") {
    const p = doc.package;
    if (!isObject(p) || typeof p.name !== "string" || p.name.toLowerCase() !== name) return false;
    return isObject(p.versions) && Object.keys(p.versions).length > 0;
  }
  return false;
}

/** Weekly npm downloads, or null when unavailable. Never throws. */
export async function npmWeeklyDownloads(name, ctx = {}) {
  // The downloads API takes scoped names as-is ("@types/node"); names are validated before this call.
  const url = `${base(ctx, "npm-downloads")}/downloads/point/last-week/${name}`;
  const r = await getJson(url, { ...ctx, retries: 0 });
  const n = Number(r?.json?.downloads);
  return r.ok && Number.isFinite(n) ? { period: "week", count: n } : null;
}
