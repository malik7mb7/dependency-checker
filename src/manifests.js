// Read direct dependencies from project manifests. Only these files are opened:
// package.json, requirements*.txt, pyproject.toml, composer.json.
// Files with credentials (.npmrc, pip.conf, auth.json, .env) are never opened.

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseToml } from "./toml.js";

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REQUIREMENT = 10_000;
const NPM_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const PUBLIC_PYPI_HOSTS = new Set(["pypi.org", "pypi.python.org", "files.pythonhosted.org", "test.pypi.org"]);
const COMPOSER_PLATFORM = /^(php(-64bit|-ipv6|-zts|-debug)?|hhvm|composer|composer-plugin-api|composer-runtime-api)$/i;

function isInside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Read a manifest. Symbolic links are refused, and the real path must stay inside
 * the project folder, so a link such as requirements.txt -> ~/.npmrc is never read.
 */
function readText(file, root = dirname(resolve(file))) {
  const st = lstatSync(file);
  if (st.isSymbolicLink()) throw new Error(`${basename(file)} is a symbolic link and was not read`);
  if (!st.isFile()) throw new Error(`${basename(file)} is not a regular file`);
  if (st.size > MAX_BYTES) throw new Error(`${basename(file)} is larger than 5 MB`);
  if (!isInside(realpathSync(root), realpathSync(file))) throw new Error(`${basename(file)} is outside the project folder and was not read`);
  return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

// ---------- npm ----------

/** Classify a package.json version spec. Returns { name } to check, or { skip } with a reason. */
export function classifyNpmSpec(key, spec) {
  if (typeof spec !== "string") return { name: key };
  const s = spec.trim();
  if (s.startsWith("npm:")) {
    const rest = s.slice(4);
    const at = rest.indexOf("@", rest.startsWith("@") ? 1 : 0);
    return { name: at === -1 ? rest : rest.slice(0, at) };
  }
  if (/^(file|link|portal|workspace|patch|exec):/i.test(s)) return { skip: `local or workspace dependency (${s.split(":")[0]}:), not from the npm registry` };
  if (/^(git\+|git:|github:|gitlab:|bitbucket:|gist:|https?:)/i.test(s)) return { skip: "installed from git or a URL, not from the npm registry" };
  if (s.includes("/") || s.startsWith(".") || s.startsWith("~")) return { skip: "installed from a path or a git shorthand, not from the npm registry" };
  return { name: key };
}

export function readPackageJson(file, rel, root) {
  const items = [];
  const notes = [];
  const pkg = JSON.parse(readText(file, root));
  if (!pkg || typeof pkg !== "object") throw new Error("package.json is not an object");
  const dir = dirname(file);
  const npmrc = existsSync(join(dir, ".npmrc"));
  if (npmrc) notes.push(`${rel}: a .npmrc file exists next to it and was not read; scoped packages not found on npm are reported as unknown. Use --private for scopes served by a private registry.`);
  for (const field of NPM_FIELDS) {
    const deps = pkg[field];
    if (!deps || typeof deps !== "object") continue;
    for (const [key, spec] of Object.entries(deps)) {
      const c = classifyNpmSpec(key, spec);
      const item = { ecosystem: "npm", name: c.name ?? key, source: `${rel} (${field})` };
      if (c.skip) item.skip = c.skip;
      else if (npmrc && item.name.startsWith("@")) item.privateHint = "the project has a .npmrc that may point this scope to a private registry";
      items.push(item);
    }
  }
  return { items, notes };
}

// ---------- PyPI ----------

/** Extract a PEP 508 name from a requirement string. Returns { name } or { skip } or null. */
export function parsePep508(req) {
  const s = String(req).trim();
  if (!s) return null;
  if (s.length > MAX_REQUIREMENT) return { invalid: s.slice(0, 40) };
  // Each \s* is followed by a character it cannot match, so these patterns stay linear.
  const directUrl = /^[A-Za-z0-9][A-Za-z0-9._-]*\s*(?:\[[^\]]*\]\s*)?@/.test(s);
  if (/^(https?|git\+\w+|file):/i.test(s) || /^[./~\\]/.test(s) || (!directUrl && /\.(whl|zip|tar\.gz|tgz)$/i.test(s))) {
    const egg = /#egg=([A-Za-z0-9._-]+)/.exec(s);
    return { skip: "installed from a URL or path, not from PyPI", ...(egg ? { name: egg[1] } : {}) };
  }
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\]\s*)?(.*)$/s.exec(s);
  if (!m) return { invalid: s };
  const rest = m[2];
  if (rest && !/^([<>=!~;@(,]|$)/.test(rest)) return { invalid: s };
  if (/^@/.test(rest)) return { name: m[1], skip: "installed from a direct URL, not from PyPI" };
  return { name: m[1] };
}

function isPublicIndex(url) {
  try {
    return PUBLIC_PYPI_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Read a requirements file (follows -r includes inside the project). */
export function readRequirements(file, rel, root, seen = new Set(), depth = 0) {
  const items = [];
  const notes = [];
  const errors = [];
  let privateIndex = false;
  const abs = resolve(file);
  if (seen.has(abs) || depth > 5) return { items, notes, errors, privateIndex };
  seen.add(abs);
  const physical = readText(abs, root).split(/\r?\n/);
  // Join "\" continuations, but keep the number of the line where each entry starts.
  const lines = [];
  for (let i = 0; i < physical.length; i++) {
    const start = i;
    let text = physical[i];
    while (text.endsWith("\\") && i + 1 < physical.length) text = text.slice(0, -1) + " " + physical[++i];
    lines.push([start + 1, text]);
  }
  lines.forEach(([lineNo, raw]) => {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) return;
    const where = `${rel}:${lineNo}`;
    const opt = /^(-[a-zA-Z]|--[a-z-]+)(?:[=\s]\s*(.*))?$/.exec(line) ?? (/^-[a-zA-Z]\S/.test(line) ? [line, line.slice(0, 2), line.slice(2)] : null);
    if (opt) {
      const [, flag, valueRaw] = opt;
      const value = (valueRaw ?? "").trim();
      if (flag === "-r" || flag === "--requirement") {
        const target = resolve(dirname(abs), value);
        const inside = relative(root, target);
        if (!value || !isInside(root, target)) errors.push(`${where}: an included file is outside the project and was not read`);
        else if (!existsSync(target)) errors.push(`${where}: an included file does not exist`);
        else {
          try {
            const sub = readRequirements(target, inside.split(sep).join("/"), root, seen, depth + 1);
            items.push(...sub.items);
            notes.push(...sub.notes);
            errors.push(...sub.errors);
            privateIndex ||= sub.privateIndex;
          } catch (err) {
            errors.push(`${where}: ${err.message}`);
          }
        }
      } else if (["-i", "--index-url", "--extra-index-url", "-f", "--find-links"].includes(flag)) {
        if (!isPublicIndex(value)) privateIndex = true;
      } else if (flag === "--no-index") {
        privateIndex = true;
      } else if (flag === "-e" || flag === "--editable") {
        notes.push(`${where}: an editable install was not checked`);
      }
      return;
    }
    const r = parsePep508(line);
    if (!r) return;
    if (r.invalid) {
      errors.push(`${where}: this line is not a valid requirement and was not checked`);
      return;
    }
    if (r.skip && !r.name) {
      notes.push(`${where}: a requirement from a URL or path is not from PyPI and was not checked`);
      return;
    }
    items.push({ ecosystem: "pypi", name: r.name, source: where, ...(r.skip ? { skip: r.skip } : {}) });
  });
  return { items, notes, errors, privateIndex };
}

export function readPyproject(file, rel, root) {
  const doc = parseToml(readText(file, root));
  const items = [];
  const notes = [];
  const errors = [];
  let privateIndex = false;
  const addReq = (req, where) => {
    if (typeof req !== "string") return;
    const r = parsePep508(req);
    if (!r) return;
    if (r.invalid) errors.push(`${where}: an entry is not a valid requirement and was not checked`);
    else if (r.skip && !r.name) notes.push(`${where}: a requirement from a URL or path is not from PyPI and was not checked`);
    else items.push({ ecosystem: "pypi", name: r.name, source: where, ...(r.skip ? { skip: r.skip } : {}) });
  };

  const project = doc.project ?? {};
  for (const req of arr(project.dependencies)) addReq(req, `${rel} (project.dependencies)`);
  for (const [group, reqs] of Object.entries(obj(project["optional-dependencies"]))) {
    for (const req of arr(reqs)) addReq(req, `${rel} (optional-dependencies.${group})`);
  }
  for (const [group, reqs] of Object.entries(obj(doc["dependency-groups"]))) {
    for (const req of arr(reqs)) addReq(req, `${rel} (dependency-groups.${group})`);
  }

  const poetry = obj(doc.tool?.poetry);
  const poetryTables = [["dependencies", poetry.dependencies], ["dev-dependencies", poetry["dev-dependencies"]]];
  for (const [g, def] of Object.entries(obj(poetry.group))) poetryTables.push([`group.${g}.dependencies`, def?.dependencies]);
  for (const [label, table] of poetryTables) {
    for (const [name, spec] of Object.entries(obj(table))) {
      if (name.toLowerCase() === "python") continue;
      const where = `${rel} (tool.poetry.${label})`;
      const item = { ecosystem: "pypi", name, source: where };
      const specs = Array.isArray(spec) ? spec : [spec];
      if (specs.some((s) => s && typeof s === "object" && (s.git || s.path || s.url))) item.skip = "installed from git, a path or a URL, not from PyPI";
      else if (specs.some((s) => s && typeof s === "object" && s.source)) item.privateHint = "pyproject.toml assigns it to a custom package source";
      items.push(item);
    }
  }

  const uv = obj(doc.tool?.uv);
  const sources = obj(uv.sources);
  for (const it of items) {
    const key = Object.keys(sources).find((k) => k.toLowerCase().replace(/[-_.]+/g, "-") === it.name.toLowerCase().replace(/[-_.]+/g, "-"));
    if (!key) continue;
    const specs = Array.isArray(sources[key]) ? sources[key] : [sources[key]];
    if (specs.some((s) => s && (s.git || s.path || s.url || s.workspace))) it.skip = "installed from git, a path, a URL or the workspace, not from PyPI";
    else if (specs.some((s) => s && s.index)) it.privateHint = "pyproject.toml assigns it to a custom index";
  }

  const indexUrls = [
    ...arr(poetry.source).map((s) => s?.url),
    ...arr(uv.index).map((s) => s?.url),
    uv["index-url"],
    ...arr(uv["extra-index-url"]),
    ...arr(doc.tool?.pdm?.source).map((s) => s?.url),
  ].filter((u) => typeof u === "string");
  if (indexUrls.some((u) => !isPublicIndex(u))) privateIndex = true;
  return { items, notes, errors, privateIndex };
}

// ---------- Composer ----------

export function readComposerJson(file, rel, root) {
  const doc = JSON.parse(readText(file, root));
  if (!doc || typeof doc !== "object") throw new Error("composer.json is not an object");
  const items = [];
  const notes = [];
  const repos = doc.repositories;
  const repoList = Array.isArray(repos) ? repos : repos && typeof repos === "object" ? Object.entries(repos).map(([k, v]) => (v === false ? { [k]: false } : v)) : [];
  const custom = repoList.some((r) => r && typeof r === "object" && !(Object.keys(r).length === 1 && Object.values(r)[0] === false));
  const noPackagist = repoList.some((r) => r && r["packagist.org"] === false) || (repos && !Array.isArray(repos) && repos["packagist.org"] === false);
  const hint = noPackagist
    ? "composer.json turns Packagist off, so packages come from its own repositories"
    : custom
      ? "composer.json declares custom repositories"
      : undefined;
  for (const field of ["require", "require-dev"]) {
    for (const name of Object.keys(obj(doc[field]))) {
      if (COMPOSER_PLATFORM.test(name) || /^(ext|lib)-/i.test(name)) continue;
      items.push({ ecosystem: "composer", name, source: `${rel} (${field})`, ...(hint ? { privateHint: hint } : {}) });
    }
  }
  return { items, notes };
}

// ---------- scanning ----------

function obj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}
function arr(v) {
  return Array.isArray(v) ? v : [];
}

function readOne(file, rel, root) {
  const name = basename(file).toLowerCase();
  if (name === "package.json") return readPackageJson(file, rel, root);
  if (name === "composer.json") return readComposerJson(file, rel, root);
  if (name === "pyproject.toml") return readPyproject(file, rel, root);
  if (/\.txt$/.test(name)) return readRequirements(file, rel, root);
  throw new Error(`${basename(file)} is not a supported manifest (package.json, requirements*.txt, pyproject.toml, composer.json)`);
}

/**
 * Collect dependencies from a project folder or one manifest file.
 * Returns { items, notes, errors, files }.
 */
export function scanProject(target = ".") {
  const abs = resolve(target);
  if (!existsSync(abs)) throw new Error(`Not found: ${target}`);
  const st = lstatSync(abs).isSymbolicLink() && !statSync(abs).isDirectory() ? lstatSync(abs) : statSync(abs);
  const root = st.isDirectory() ? abs : dirname(abs);
  const files = [];
  if (st.isDirectory()) {
    for (const f of ["package.json", "composer.json", "pyproject.toml"]) if (existsSync(join(abs, f))) files.push(join(abs, f));
    for (const f of readdirSync(abs).sort()) if (/^requirements.*\.txt$/i.test(f)) files.push(join(abs, f));
    const reqDir = join(abs, "requirements");
    if (existsSync(reqDir) && statSync(reqDir).isDirectory()) {
      for (const f of readdirSync(reqDir).sort()) if (/\.txt$/i.test(f)) files.push(join(reqDir, f));
    }
  } else files.push(abs);

  const items = [];
  const notes = [];
  const errors = [];
  const seenReq = new Set();
  let pypiPrivate = false;
  for (const file of files) {
    const rel = relative(root, file).split(sep).join("/") || basename(file);
    if (seenReq.has(resolve(file))) continue;
    try {
      const r = /\.txt$/i.test(file) ? readRequirements(file, rel, root, seenReq) : readOne(file, rel, root);
      items.push(...r.items);
      notes.push(...r.notes);
      errors.push(...(r.errors ?? []));
      if (r.privateIndex) {
        pypiPrivate = true;
        notes.push(`${rel}: uses a package index other than PyPI; Python packages not found on PyPI are reported as unknown.`);
      }
    } catch (err) {
      errors.push(`${rel}: ${err.message}`);
    }
  }
  if (pypiPrivate) {
    for (const it of items) if (it.ecosystem === "pypi" && !it.privateHint) it.privateHint = "the project uses a package index other than PyPI";
  }
  return { items, notes, errors, files: files.map((f) => relative(root, f).split(sep).join("/") || basename(f)) };
}
