// Turn registry answers into results. The rule throughout: an answer we could not get
// is "unknown", never "ok".

import {
  ECOSYSTEMS,
  REGISTRY_NAMES,
  ecosystemOf,
  invalidReason,
  isPopular,
  normalizeName,
  popularElsewhere,
  similarPopular,
} from "./names.js";
import { lookup, npmWeeklyDownloads } from "./registries.js";
import { cleanText } from "./text.js";

export const DEFAULTS = {
  staleYears: 2,
  newDays: 30,
  concurrency: 4,
  timeout: 15_000,
  retries: 2,
  typosquat: true,
};

// A look-alike name is not reported when the package is clearly established.
const ESTABLISHED = { weeklyDownloads: 50_000, monthlyDownloads: 100_000, years: 2, versions: 10 };
const DAY = 24 * 60 * 60 * 1000;
const YEAR = 365.25 * DAY;

const LEVEL_RANK = { info: 0, warn: 1, unknown: 2, fail: 3 };

function compilePattern(raw) {
  let text = String(raw).trim();
  let ecosystem = null;
  const m = /^([a-z]+):(.+)$/i.exec(text);
  if (m && !text.startsWith("@")) {
    ecosystem = ecosystemOf(m[1]);
    if (!ecosystem) throw new Error(`--private: unknown ecosystem "${m[1]}" in "${raw}"`);
    text = m[2];
  }
  if (/^@[^/]+$/.test(text)) text += "/*"; // "@acme" means the whole scope
  const toRe = (t) => new RegExp(`^${t.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  // PyPI names are compared in their PEP 503 form, so "acme_tools" also matches "acme-tools".
  return { ecosystem, re: toRe(text), rePypi: toRe(text.toLowerCase().replace(/[-_.]+/g, "-")), raw: String(raw) };
}

function matchesPrivate(patterns, ecosystem, name) {
  return (
    patterns.find(
      (p) =>
        (p.ecosystem === null || p.ecosystem === ecosystem) &&
        (ecosystem === "pypi" ? p.rePypi.test(name) : p.re.test(name)),
    ) ?? null
  );
}

function fmtDate(d) {
  return d.toISOString().slice(0, 10);
}

function ago(ms) {
  const years = ms / YEAR;
  if (years >= 1) return `${years.toFixed(1)} years ago`;
  const days = Math.max(0, Math.floor(ms / DAY));
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function statusOf(findings) {
  let worst = -1;
  for (const f of findings) worst = Math.max(worst, LEVEL_RANK[f.level] ?? 0);
  if (worst === LEVEL_RANK.fail) return "fail";
  if (worst === LEVEL_RANK.unknown) return "unknown";
  if (worst === LEVEL_RANK.warn) return "warn";
  return "ok";
}

/** Merge duplicate entries (same ecosystem and normalized name), keeping every source. */
export function dedupe(items) {
  const map = new Map();
  for (const it of items) {
    const key = `${it.ecosystem}\u0000${normalizeName(it.ecosystem, it.name)}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...it, sources: it.source ? [it.source] : [] });
    } else {
      if (it.source && !prev.sources.includes(it.source)) prev.sources.push(it.source);
      if (!prev.privateHint && it.privateHint) prev.privateHint = it.privateHint;
      // A registry entry wins over a skipped one (e.g. the same name used as git dep and from npm).
      if (prev.skip && !it.skip) prev.skip = undefined;
    }
  }
  return [...map.values()];
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function isEstablished(meta, downloads, now) {
  if (downloads) {
    if (downloads.period === "week" && downloads.count >= ESTABLISHED.weeklyDownloads) return true;
    if (downloads.period === "month" && downloads.count >= ESTABLISHED.monthlyDownloads) return true;
  }
  return Boolean(
    meta.createdAt && now - meta.createdAt >= ESTABLISHED.years * YEAR && meta.versionsCount >= ESTABLISHED.versions,
  );
}

/** Check one package. `item` is { ecosystem, name, sources?, skip?, privateHint? }. */
export async function checkOne(item, opts) {
  const { ecosystem } = item;
  const name = normalizeName(ecosystem, item.name);
  const registry = REGISTRY_NAMES[ecosystem] ?? ecosystem;
  const base = { ecosystem, name, sources: item.sources ?? (item.source ? [item.source] : []) };
  const findings = [];

  if (item.skip) {
    return { ...base, status: "skipped", findings: [{ code: "not_registry", level: "info", message: item.skip }] };
  }
  const priv = matchesPrivate(opts.privatePatterns, ecosystem, name);
  if (priv) {
    return {
      ...base,
      status: "skipped",
      findings: [{ code: "private", level: "info", message: `matches --private ${priv.raw}; not checked against ${registry}` }],
    };
  }
  const bad = invalidReason(ecosystem, item.name);
  if (bad) {
    return { ...base, status: "fail", findings: [{ code: "invalid_name", level: "fail", message: `${bad}; it cannot exist on ${registry}` }] };
  }

  const r = await lookup(ecosystem, name, opts);

  if (r.state === "error") {
    findings.push({
      code: r.error.kind,
      level: "unknown",
      message: `not verified: ${r.error.message}`,
      ...(r.error.status ? { httpStatus: r.error.status } : {}),
    });
    return { ...base, status: "unknown", findings };
  }

  if (r.state === "not_found") {
    if (item.privateHint) {
      findings.push({ code: "not_found_private_source", level: "unknown", message: `not found on ${registry}, and ${item.privateHint}; check it by hand` });
      return { ...base, status: "unknown", findings };
    }
    let message = `not found on ${registry}; the name may be invented (do not install it)`;
    const similar = opts.typosquat ? similarPopular(ecosystem, name) : null;
    if (similar) message += `. Did you mean "${similar.name}"?`;
    const elsewhere = popularElsewhere(ecosystem, name);
    if (elsewhere.length) message += ` "${name}" is a ${elsewhere.map((e) => REGISTRY_NAMES[e]).join(" / ")} package name; check the ecosystem.`;
    findings.push({ code: "not_found", level: "fail", message, ...(similar ? { didYouMean: similar.name } : {}) });
    return { ...base, status: "fail", findings };
  }

  const meta = r.meta;
  const now = opts.now;

  if (meta.unpublished) findings.push({ code: "unpublished", level: "fail", message: `all versions were unpublished from ${registry}` });
  if (meta.securityHolding) {
    findings.push({ code: "security_holding", level: "fail", message: `${registry} replaced this package with a security placeholder (it was removed, usually as malware)` });
  }
  if (meta.deprecated) findings.push({ code: "deprecated", level: "warn", message: `latest version is deprecated: ${cleanText(meta.deprecated)}` });
  if (meta.abandoned === true) findings.push({ code: "abandoned", level: "warn", message: "marked abandoned on Packagist" });
  else if (typeof meta.abandoned === "string") {
    const replacement = cleanText(meta.abandoned, 214);
    findings.push({ code: "abandoned", level: "warn", message: `marked abandoned on Packagist; suggested replacement: ${replacement}`, replacement });
  }
  if (ecosystem === "pypi") {
    const reason = meta.statusReason ? ` (${cleanText(meta.statusReason)})` : "";
    if (meta.status === "quarantined") findings.push({ code: "quarantined", level: "fail", message: `PyPI quarantined this project; no files can be installed${reason}` });
    else if (meta.status === "archived") findings.push({ code: "archived", level: "warn", message: `archived on PyPI; no new releases will come${reason}` });
    else if (meta.status === "deprecated") findings.push({ code: "deprecated", level: "warn", message: `marked deprecated on PyPI${reason}` });
    else if (meta.status !== "active") findings.push({ code: "project_status", level: "warn", message: `PyPI project status "${cleanText(meta.status, 40)}"${reason}` });
    if (meta.status !== "quarantined" && meta.filesCount === 0) {
      findings.push({ code: "no_files", level: "warn", message: "the project exists but has no files to install (possibly a reserved or emptied name)" });
    }
    if (meta.allYanked) findings.push({ code: "all_yanked", level: "warn", message: "every file of this project is yanked" });
  }

  const isNew = Boolean(meta.createdAt && now - meta.createdAt < opts.newDays * DAY);
  if (isNew) {
    findings.push({ code: "new_package", level: "warn", message: `first published ${fmtDate(meta.createdAt)} (${ago(now - meta.createdAt)}); new packages deserve a closer look` });
  }
  if (meta.securityHolding) {
    // Already a failure; age says nothing useful about a placeholder.
  } else if (meta.lastReleaseAt) {
    if (now - meta.lastReleaseAt > opts.staleYears * YEAR) {
      findings.push({ code: "stale", level: "warn", message: `no release since ${fmtDate(meta.lastReleaseAt)} (${ago(now - meta.lastReleaseAt)}); it may be abandoned` });
    }
  } else if (!meta.unpublished && meta.filesCount !== 0) {
    findings.push({ code: "no_release_dates", level: "info", message: "the registry gave no release dates, so age was not checked" });
  }

  let downloads = meta.downloads ?? null;
  if (opts.typosquat && !isPopular(ecosystem, name)) {
    const similar = similarPopular(ecosystem, name);
    if (similar) {
      // With an npm mirror, do not send the name to the public downloads API unless asked to.
      const publicDownloads = !opts.registries?.npm || Boolean(opts.registries?.["npm-downloads"]);
      if (ecosystem === "npm" && !downloads && publicDownloads) downloads = await npmWeeklyDownloads(name, opts);
      if (!isEstablished(meta, downloads, now)) {
        const level = isNew ? "fail" : "warn";
        findings.push({
          code: "typosquat_suspect",
          level,
          message: `name is close to the popular "${similar.name}" (${similar.reason}); make sure this is the package you want`,
          similarTo: similar.name,
        });
      }
    }
  }

  const result = { ...base, status: statusOf(findings), findings, meta: serializeMeta(meta, downloads) };
  return result;
}

function serializeMeta(meta, downloads) {
  const out = {};
  if (meta.latest) out.latest = cleanText(meta.latest, 100);
  if (typeof meta.versionsCount === "number") out.versions = meta.versionsCount;
  if (meta.createdAt) out.firstRelease = meta.createdAt.toISOString();
  if (meta.lastReleaseAt) out.lastRelease = meta.lastReleaseAt.toISOString();
  if (downloads) out.downloads = downloads;
  return out;
}

/**
 * Check a list of packages.
 * @param {Array<{ecosystem:string,name:string,source?:string,skip?:string,privateHint?:string}>} items
 * @param {object} [options] see DEFAULTS; also fetch, sleep, now, private, registries, userAgent
 */
export async function checkPackages(items, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  opts.now = options.now instanceof Date ? options.now.getTime() : Number(options.now ?? Date.now());
  opts.privatePatterns = (options.private ?? []).map(compilePattern);
  for (const it of items) {
    if (!ECOSYSTEMS.includes(it.ecosystem)) throw new Error(`Unknown ecosystem "${it.ecosystem}"`);
  }
  const unique = dedupe(items);
  const results = await pool(unique, opts.concurrency, (it) => checkOne(it, opts));
  return { results, summary: summarize(results) };
}

export function summarize(results) {
  const s = { total: results.length, ok: 0, warn: 0, fail: 0, unknown: 0, skipped: 0 };
  for (const r of results) s[r.status]++;
  return s;
}

/** 0 clean, 1 failures (or warnings with strict), 3 something not verified. */
export function exitCodeFor(summary, { strict = false } = {}) {
  if (summary.fail > 0 || (strict && summary.warn > 0)) return 1;
  if (summary.unknown > 0) return 3;
  return 0;
}
