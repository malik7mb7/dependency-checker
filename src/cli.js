#!/usr/bin/env node
// dependency-checker command line.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULTS, checkPackages, exitCodeFor } from "./check.js";
import { parseInstallCommand } from "./commands.js";
import { parsePep508, scanProject } from "./manifests.js";
import { ECOSYSTEMS, REGISTRY_NAMES, ecosystemOf } from "./names.js";
import { DEFAULT_REGISTRIES } from "./registries.js";
import { cleanText } from "./text.js";
import { VERSION } from "./version.js";

export const HELP = `dependency-checker ${VERSION}
Check that packages exist on npm, PyPI and Packagist, spot look-alike names,
and find deprecated or abandoned dependencies. Reads registry metadata only;
nothing is installed or run.

Usage:
  dependency-checker check <ecosystem:name>...      check names (e.g. npm:express pypi:requests)
  dependency-checker check -e pypi <name>...        same, with one ecosystem for all names
  dependency-checker check --cmd "<install command>"  check the packages in an install command
  dependency-checker check -                        read names from standard input, one per line
  dependency-checker scan [folder or file]          check a project's direct dependencies

Ecosystems: npm, pypi (also: pip), composer (also: packagist)

Options:
  -e, --ecosystem <name>   ecosystem for names without a prefix
      --cmd <text>         install command to read names from (repeatable)
      --json               print JSON instead of text
      --strict             exit 1 on warnings too
      --private <pattern>  do not look these up, e.g. @acme, npm:@acme/*, acme-*, vendor/* (repeatable)
      --stale-years <n>    warn when the last release is older than this (default ${DEFAULTS.staleYears})
      --new-days <n>       warn when the first release is newer than this (default ${DEFAULTS.newDays})
      --no-typosquat       do not compare names with popular packages
      --registry <e=url>   use another registry URL without authentication (repeatable)
                           keys: ${Object.keys(DEFAULT_REGISTRIES).join(", ")}
      --concurrency <n>    parallel requests (default ${DEFAULTS.concurrency}, max 10)
      --timeout <ms>       time limit per request (default ${DEFAULTS.timeout})
      --user-agent <text>  User-Agent header to send
  -h, --help               show this help
  -v, --version            show the version

Exit codes: 0 all verified and no failure, 1 failure found (or warning with --strict),
            2 usage error, 3 some packages could not be verified (unknown is not safe)
`;

export class UsageError extends Error {}

const VALUE = new Set(["-e", "--ecosystem", "--cmd", "--private", "--stale-years", "--new-days", "--registry", "--concurrency", "--timeout", "--user-agent"]);
const FLAGS = new Set(["--json", "--strict", "--no-typosquat", "-h", "--help", "-v", "--version"]);

export function parseArgs(argv) {
  const o = { command: null, positional: [], cmd: [], private: [], registries: {}, json: false, strict: false, typosquat: true };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === "--") {
      // Everything after "--" is a command or a name, never an option.
      for (const rest of argv.slice(i + 1)) {
        if (o.command === null) o.command = rest;
        else o.positional.push(rest);
      }
      break;
    }
    let v;
    if ((a.startsWith("--") || /^-[a-z]=/.test(a)) && a.includes("=")) [a, v] = [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)];
    if (FLAGS.has(a)) {
      if (v !== undefined) throw new UsageError(`${a} does not take a value`);
      if (a === "--json") o.json = true;
      else if (a === "--strict") o.strict = true;
      else if (a === "--no-typosquat") o.typosquat = false;
      else if (a === "-h" || a === "--help") o.help = true;
      else o.version = true;
      continue;
    }
    if (VALUE.has(a)) {
      if (v === undefined) {
        v = argv[++i];
        if (v === undefined) throw new UsageError(`Missing value for ${a}`);
      }
      if (a === "-e" || a === "--ecosystem") {
        o.ecosystem = ecosystemOf(v);
        if (!o.ecosystem) throw new UsageError(`Unknown ecosystem "${v}". Use npm, pypi or composer.`);
      } else if (a === "--cmd") o.cmd.push(v);
      else if (a === "--private") {
        const prefix = /^([A-Za-z]+):/.exec(v);
        if (prefix && !ecosystemOf(prefix[1])) throw new UsageError(`--private: unknown ecosystem "${prefix[1]}" in "${v}"`);
        if (!v.replace(/^[A-Za-z]+:/, "").trim()) throw new UsageError("--private needs a pattern");
        o.private.push(v);
      }
      else if (a === "--registry") {
        const eq = v.indexOf("=");
        const key = eq === -1 ? "" : v.slice(0, eq).toLowerCase();
        const url = eq === -1 ? "" : v.slice(eq + 1);
        const k = key === "npm-downloads" ? key : ecosystemOf(key);
        if (!k) throw new UsageError(`--registry needs <ecosystem>=<url>, e.g. npm=https://registry.example.com`);
        let parsed;
        try {
          parsed = new URL(url);
        } catch {
          throw new UsageError(`--registry: "${url}" is not a URL`);
        }
        if (!/^https?:$/.test(parsed.protocol)) throw new UsageError("--registry: only http and https URLs are supported");
        if (parsed.username || parsed.password) throw new UsageError("--registry: do not put credentials in the URL; private registries with login are not supported");
        if (parsed.search || parsed.hash || url.includes("?") || url.includes("#")) throw new UsageError("--registry: the URL must not have a query (?) or a fragment (#)");
        if (k === "pypi" && /\/simple\/?$/i.test(parsed.pathname)) {
          throw new UsageError(`--registry: give the PyPI host root without /simple (for example ${parsed.origin}${parsed.pathname.replace(/\/simple\/?$/i, "") || ""}); /simple/<name>/ is added for each package`);
        }
        o.registries[k] = url;
      } else if (a === "--user-agent") o.userAgent = v;
      else {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) throw new UsageError(`${a} needs a number`);
        if (a === "--stale-years") o.staleYears = n;
        else if (a === "--new-days") o.newDays = n;
        else if (a === "--concurrency") o.concurrency = Math.min(10, Math.max(1, Math.floor(n)));
        else o.timeout = Math.max(1, Math.floor(n));
      }
      continue;
    }
    if (a.startsWith("-") && a !== "-") throw new UsageError(`Unknown option: ${a}`);
    if (o.command === null) o.command = a;
    else o.positional.push(a);
  }
  return o;
}

/** "npm:express@4", "pypi:requests==2", "composer:monolog/monolog:^3", or a bare name with a default ecosystem. */
export function parseSpec(spec, defaultEcosystem) {
  const s = String(spec).trim();
  let eco = null;
  let name = s;
  const m = /^([A-Za-z]+):(.+)$/.exec(s);
  if (m && ecosystemOf(m[1])) {
    eco = ecosystemOf(m[1]);
    name = m[2];
  } else eco = defaultEcosystem ?? null;
  if (!eco) throw new UsageError(`"${s}": add an ecosystem prefix (npm:, pypi:, composer:) or use -e`);
  name = name.trim();
  if (eco === "npm") {
    const at = name.indexOf("@", name.startsWith("@") ? 1 : 0);
    if (at > 0) name = name.slice(0, at);
  } else if (eco === "pypi") {
    const r = parsePep508(name);
    if (r?.name) name = r.name;
  } else if (eco === "composer") {
    name = name.split(/[:=\s]/)[0];
  }
  return { ecosystem: eco, name, source: "argument" };
}

const LABEL = { ok: "OK", warn: "WARN", fail: "FAIL", unknown: "UNKN", skipped: "SKIP" };
const ORDER = { fail: 0, unknown: 1, warn: 2, skipped: 3, ok: 4 };

export function formatText(report) {
  const lines = [];
  const { results, summary, notes = [], errors = [] } = report;
  const byEco = ECOSYSTEMS.map((e) => [e, results.filter((r) => r.ecosystem === e).length]).filter(([, n]) => n > 0);
  lines.push(`dependency-checker ${VERSION}: ${summary.total} package${summary.total === 1 ? "" : "s"}${byEco.length ? ` (${byEco.map(([e, n]) => `${REGISTRY_NAMES[e]} ${n}`).join(", ")})` : ""}`);
  lines.push("");
  const sorted = [...results].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name));
  for (const r of sorted) {
    lines.push(`${LABEL[r.status].padEnd(4)}  ${r.ecosystem.padEnd(8)}  ${cleanText(r.name, 214)}`);
    for (const f of r.findings) if (f.level !== "info" || r.status === "skipped") lines.push(`      ${cleanText(f.message, 1000)}`);
  }
  for (const e of errors) lines.push(`ERROR ${cleanText(e, 1000)}`);
  if (notes.length) {
    lines.push("");
    for (const n of notes) lines.push(`Note: ${cleanText(n, 1000)}`);
  }
  lines.push("");
  lines.push(`Result: ${summary.fail} failed, ${summary.warn} warning${summary.warn === 1 ? "" : "s"}, ${summary.unknown} not verified, ${summary.ok} ok, ${summary.skipped} skipped.`);
  if (summary.unknown > 0 || errors.length) lines.push("Not verified does not mean safe: check those packages by hand or run again later.");
  return lines.join("\n") + "\n";
}

async function readStdin(stdin) {
  let s = "";
  for await (const chunk of stdin) s += chunk;
  return s;
}

/**
 * Run the CLI. Returns the exit code. `io` lets tests replace stdout, stderr,
 * stdin, fetch, sleep and the current time.
 */
export async function main(argv, io = {}) {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    err.write(`${cleanText(e.message, 1000)}\nRun "dependency-checker --help" for usage.\n`);
    return 2;
  }
  if (o.help) {
    out.write(HELP);
    return 0;
  }
  if (o.version) {
    out.write(`${VERSION}\n`);
    return 0;
  }

  let items = [];
  let notes = [];
  let errors = [];
  try {
    if (o.command === "check") {
      for (const p of o.positional) {
        if (p === "-") {
          const text = await readStdin(io.stdin ?? process.stdin);
          for (const line of text.split(/\r?\n/)) {
            const t = line.replace(/#.*$/, "").trim();
            if (t) items.push(parseSpec(t, o.ecosystem));
          }
        } else items.push(parseSpec(p, o.ecosystem));
      }
      for (const c of o.cmd) {
        const r = parseInstallCommand(c);
        items.push(...r.items);
        notes.push(...r.notes);
        errors.push(...r.unparsed.map((u) => `could not read an install command (${u}); its packages were not checked`));
        if (r.items.length === 0 && r.notes.length === 0) notes.push(`no install command found in "${c}"`);
      }
      if (items.length === 0 && notes.length === 0) throw new UsageError("Nothing to check. Give package names or --cmd.");
      if (items.length === 0) errors.push("no package names were found to check");
    } else if (o.command === "scan") {
      if (o.positional.length > 1) throw new UsageError("scan takes one folder or file");
      if (o.cmd.length) throw new UsageError("--cmd belongs to the check command");
      const r = scanProject(o.positional[0] ?? ".");
      items = r.items;
      notes = r.notes;
      errors = r.errors;
      if (r.files.length === 0) throw new UsageError("No package.json, requirements*.txt, pyproject.toml or composer.json found.");
    } else if (o.command === null) {
      throw new UsageError("Missing command: check or scan.");
    } else {
      throw new UsageError(`Unknown command "${o.command}". Use check or scan.`);
    }
  } catch (e) {
    err.write(`${cleanText(e.message, 1000)}\n${e instanceof UsageError ? 'Run "dependency-checker --help" for usage.\n' : ""}`);
    return 2;
  }

  const report = await checkPackages(items, {
    fetch: io.fetch,
    sleep: io.sleep,
    now: io.now,
    private: o.private,
    registries: o.registries,
    userAgent: o.userAgent,
    typosquat: o.typosquat,
    ...(o.staleYears !== undefined ? { staleYears: o.staleYears } : {}),
    ...(o.newDays !== undefined ? { newDays: o.newDays } : {}),
    ...(o.concurrency !== undefined ? { concurrency: o.concurrency } : {}),
    ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
  });
  const pypiResults = report.results.filter((x) => x.ecosystem === "pypi" && x.status !== "skipped");
  if (o.registries.pypi && pypiResults.length > 0 && pypiResults.every((x) => x.findings.some((f) => f.code === "not_found"))) {
    notes.push(`every PyPI lookup on ${o.registries.pypi} returned "not found"; check that --registry pypi= points at the host root of a PyPI-compatible index`);
  }
  let code = exitCodeFor(report.summary, { strict: o.strict });
  if (code === 0 && errors.length) code = 3;
  if (o.json) {
    out.write(JSON.stringify({ tool: "dependency-checker", version: VERSION, ...report, notes, errors, exitCode: code }, null, 2) + "\n");
  } else {
    out.write(formatText({ ...report, notes, errors }));
  }
  return code;
}

const isMain = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`Unexpected error: ${e?.stack ?? e}\n`);
      process.exitCode = 2;
    },
  );
}

