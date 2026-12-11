// Package names: ecosystem aliases, normalization, validation and look-alike detection.

import { POPULAR } from "./popular.js";

export const ECOSYSTEMS = ["npm", "pypi", "composer"];

const ALIASES = Object.assign(Object.create(null), {
  npm: "npm", node: "npm", js: "npm", yarn: "npm", pnpm: "npm",
  pypi: "pypi", pip: "pypi", py: "pypi", python: "pypi",
  composer: "composer", packagist: "composer", php: "composer",
});

export const REGISTRY_NAMES = { npm: "npm", pypi: "PyPI", composer: "Packagist" };

/** Map a user-facing ecosystem name ("pip", "packagist", ...) to npm, pypi or composer. */
export function ecosystemOf(value) {
  const key = String(value).toLowerCase();
  return Object.hasOwn(ALIASES, key) ? ALIASES[key] : null;
}

/** Canonical form used for de-duplication and registry URLs. */
export function normalizeName(ecosystem, name) {
  const n = String(name).trim();
  if (ecosystem === "pypi") return n.toLowerCase().replace(/[-_.]+/g, "-"); // PEP 503
  if (ecosystem === "composer") return n.toLowerCase();
  return n;
}

const NPM_RE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const PYPI_RE = /^([a-z0-9]|[a-z0-9][a-z0-9._-]*[a-z0-9])$/i; // PEP 508
// Same language as the composer.json schema pattern, written so that every separator is
// required; this keeps matching linear (the schema's optional separators backtrack badly).
const COMPOSER_VENDOR_RE = /^[a-z0-9]+(?:[_.-][a-z0-9]+)*$/;
const COMPOSER_PACKAGE_RE = /^[a-z0-9]+(?:(?:[_.]|-{1,2})[a-z0-9]+)*$/;
const MAX_NAME = 214;

/** Return null when the name is valid, or a short reason when it can never exist. */
export function invalidReason(ecosystem, name) {
  if (typeof name !== "string" || name.length === 0) return "empty name";
  if (name.length > MAX_NAME) return `names are at most ${MAX_NAME} characters`;
  if (ecosystem === "npm") {
    if (!NPM_RE.test(name)) return "not a valid npm package name";
    return null;
  }
  if (ecosystem === "pypi") {
    return PYPI_RE.test(name) ? null : "not a valid Python package name (PEP 508)";
  }
  if (ecosystem === "composer") {
    if (!name.includes("/")) return 'Composer names look like "vendor/package"';
    const parts = name.toLowerCase().split("/");
    const ok = parts.length === 2 && COMPOSER_VENDOR_RE.test(parts[0]) && COMPOSER_PACKAGE_RE.test(parts[1]);
    return ok ? null : "not a valid Composer package name";
  }
  return "unknown ecosystem";
}

/** Optimal string alignment distance (Damerau-Levenshtein with adjacent swaps). */
export function editDistance(a, b, max = Infinity) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows = [];
  for (let i = 0; i <= a.length; i++) rows.push(new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) rows[i][0] = i;
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, rows[i - 2][j - 2] + 1);
      rows[i][j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
  }
  return rows[a.length][b.length];
}

// Characters that look alike in many fonts, and separators that are easy to swap.
function skeleton(name) {
  return name
    .toLowerCase()
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/[1|i]/g, "l")
    .replace(/0/g, "o")
    .replace(/[-_.\s]/g, "");
}

const AFFIXES = {
  npm: { prefix: ["node-", "js-", "nodejs-"], suffix: ["-js", ".js", "js", "-node", "-nodejs"] },
  pypi: { prefix: ["python-", "py-", "py", "python3-", "pip-"], suffix: ["-python", "-py", "py", "-python3", "3"] },
  composer: { prefix: [], suffix: [] },
};

const popularSets = Object.fromEntries(ECOSYSTEMS.map((e) => [e, new Set(POPULAR[e].map((n) => normalizeName(e, n)))]));

/** True when the name is on the bundled popular list for that ecosystem. */
export function isPopular(ecosystem, name) {
  return popularSets[ecosystem]?.has(normalizeName(ecosystem, name)) ?? false;
}

/** Other ecosystems whose popular list contains this exact name (a common AI mix-up). */
export function popularElsewhere(ecosystem, name) {
  return ECOSYSTEMS.filter((e) => e !== ecosystem && isPopular(e, normalizeName(e, name)));
}

/**
 * Find a popular package this name may imitate. Returns { name, reason } or null.
 * A name that is itself on the popular list is never reported.
 */
export function similarPopular(ecosystem, name, list = POPULAR[ecosystem] ?? []) {
  const cand = normalizeName(ecosystem, name);
  const own = new Set(list.map((p) => normalizeName(ecosystem, p)));
  if (own.has(cand)) return null;
  const candSkel = skeleton(cand);
  const affixes = AFFIXES[ecosystem] ?? { prefix: [], suffix: [] };
  let best = null;
  for (const raw of list) {
    const p = normalizeName(ecosystem, raw);
    let score = null;
    let reason = null;
    if (candSkel === skeleton(p) && candSkel.length >= 3) {
      score = 0;
      reason = "looks the same apart from separators or look-alike characters";
    } else {
      const shortest = Math.min(cand.length, p.length);
      const allowed = shortest >= 9 ? 2 : shortest >= 5 ? 1 : 0;
      if (allowed > 0) {
        const d = editDistance(cand, p, allowed);
        if (d <= allowed) {
          score = d;
          reason = d === 1 ? "one character different" : "two characters different";
        }
      }
      if (score === null && p.length >= 4) {
        const hit =
          affixes.prefix.some((a) => cand === a + p) || affixes.suffix.some((a) => cand === p + a);
        if (hit) {
          score = 3;
          reason = "the popular name with an extra prefix or suffix";
        }
      }
    }
    if (score !== null && (best === null || score < best.score)) best = { name: raw, reason, score };
  }
  return best ? { name: best.name, reason: best.reason } : null;
}
