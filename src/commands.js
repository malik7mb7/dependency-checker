// Read package names from install commands, such as the ones an AI assistant suggests.
// The command is only parsed, never run. A segment that looks like an install command but
// cannot be read is reported in `unparsed`, so the caller never treats it as checked.

import { parsePep508 } from "./manifests.js";
import { cleanText } from "./text.js";

/**
 * Split a command line into segments of words. Handles quotes, && || ; | & and newlines,
 * line continuations (\ and PowerShell `), comments (# at the start of a word) and
 * redirections (> file, 2>&1, < file), which are dropped.
 */
export function tokenize(text) {
  const segments = [[]];
  let word = null;
  let quote = null;
  let skipTarget = false;
  const s = String(text);
  const push = () => {
    if (word !== null) {
      if (skipTarget) skipTarget = false;
      else segments[segments.length - 1].push(word);
    }
    word = null;
  };
  const split = () => {
    push();
    skipTarget = false;
    if (segments[segments.length - 1].length) segments.push([]);
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < s.length) word += s[++i];
      else word += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      word ??= "";
    } else if ((c === "\\" || c === "`") && s[i + 1] === "\n") {
      i++;
    } else if ((c === "\\" || c === "`") && s[i + 1] === "\r" && s[i + 2] === "\n") {
      i += 2;
    } else if (c === "#" && word === null) {
      while (i + 1 < s.length && s[i + 1] !== "\n") i++;
    } else if (c === ">" || c === "<" || (c === "&" && s[i + 1] === ">")) {
      // Redirection: drop a file-descriptor number written just before it ("2>").
      if (word !== null && /^\d+$/.test(word)) word = null;
      push();
      if (c === "&") i++;
      while (s[i + 1] === ">" || s[i + 1] === "<") i++;
      if (s[i + 1] === "&") {
        i++;
        while (/[\d-]/.test(s[i + 1] ?? "")) i++; // 2>&1, <&-
      } else {
        skipTarget = true; // the next word is the file name
      }
    } else if (/\s/.test(c) && c !== "\n") {
      push();
    } else if (c === "\n" || c === ";" || c === "|" || c === "&") {
      split();
    } else {
      word = (word ?? "") + c;
    }
  }
  push();
  return segments.filter((seg) => seg.length > 0);
}

const NPM_COMMON_VALUE_FLAGS = ["--prefix", "--registry", "--tag", "--cache", "--userconfig", "--omit", "--include", "--install-strategy", "--loglevel"];
const VALUE_FLAGS = {
  npm: new Set([...NPM_COMMON_VALUE_FLAGS, "-w", "--workspace"]),
  // pnpm: --workspace and -w take no value
  pnpm: new Set([...NPM_COMMON_VALUE_FLAGS, "--filter", "-F", "-C", "--dir", "--config"]),
  yarn: new Set([...NPM_COMMON_VALUE_FLAGS, "--cwd"]),
  bun: new Set([...NPM_COMMON_VALUE_FLAGS, "--cwd", "--backend"]),
  run: new Set([...NPM_COMMON_VALUE_FLAGS, "-p", "--package", "-c", "--call", "-w", "--workspace"]),
  pip: new Set([
    "-r", "--requirement", "-c", "--constraint", "-e", "--editable", "-t", "--target", "--prefix", "--root",
    "-i", "--index-url", "--extra-index-url", "-f", "--find-links", "--python", "-p", "--platform",
    "--python-version", "--implementation", "--abi", "--src", "--upgrade-strategy", "--progress-bar",
    "--group", "-G", "--optional", "--extra", "--extras", "-E", "--source", "--index", "--default-index",
    "--cache-dir", "--log", "--proxy", "--retries", "--timeout", "--trusted-host", "--only-binary",
    "--no-binary", "--config-settings", "-C", "--root-user-action", "--report", "--global-option",
    "--package", "--branch", "--tag", "--rev", "--from", "--with", "--spec", "--directory", "--project",
    "--python-preference", "--resolution", "--prerelease", "--index-strategy", "--keyring-provider",
    "--constraints", "--overrides", "--suffix", "--pip-args", "--editable-path",
  ]),
  composer: new Set(["--working-dir", "-d", "--repository", "--repository-url", "--stability", "-s"]),
};
const SUDO_VALUE_FLAGS = new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-p", "--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user", "-T", "--command-timeout", "-h", "--host"]);
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
const PYTHON_VALUE_FLAGS = new Set(["-X", "-W", "-c"]);

const INSTALLER_HINT = /(^|[\s/\\])(pip[0-9.]*|npm|pnpm|yarn|bun|bunx|npx|uvx?|poetry|pipx|pipenv|pdm|composer)(\.exe|\.cmd)?\s.*\b(install|i|add|require|create|dlx|init|x|exec|tool)\b/i;

function skipOptions(w, valueFlags) {
  while (w.length && w[0].startsWith("-")) {
    const [flag, inline] = w[0].split("=", 2);
    w.shift();
    if (valueFlags.has(flag) && inline === undefined) w.shift();
  }
}

/** Remove sudo, env, VAR=value, notebook prefixes (! and %) and "python -m" launchers. */
export function stripPrefix(words) {
  const w = [...words];
  if (w.length && /^[!%]/.test(w[0])) {
    w[0] = w[0].slice(1);
    if (!w[0]) w.shift();
  }
  for (let changed = true; changed && w.length; ) {
    changed = false;
    if (w[0] === "sudo" || w[0] === "doas") {
      w.shift();
      skipOptions(w, SUDO_VALUE_FLAGS);
      changed = true;
    } else if (w[0] === "env") {
      w.shift();
      skipOptions(w, ENV_VALUE_FLAGS);
      changed = true;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) {
      w.shift();
      changed = true;
    }
  }
  if (w.length && /^(python[0-9.]*|py|python[0-9.]*w?)(\.exe)?$/i.test(w[0])) {
    const rest = w.slice(1);
    while (rest.length && rest[0].startsWith("-") && rest[0] !== "-m") {
      const flag = rest.shift();
      if (PYTHON_VALUE_FLAGS.has(flag)) rest.shift();
    }
    if (rest[0] === "-m" && rest.length >= 2) {
      w.splice(0, w.length, ...rest.slice(1));
    }
  }
  if (w.length) w[0] = w[0].replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
  return w;
}

function positional(args, valueFlags) {
  const out = [];
  const flags = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const flag = eq === -1 ? a : a.slice(0, eq);
      const inline = eq === -1 ? undefined : a.slice(eq + 1);
      if (valueFlags.has(flag) && inline === undefined) {
        flags.push([flag, args[i + 1]]);
        i++;
      } else flags.push([flag, inline]);
      continue;
    }
    out.push(a);
  }
  return { names: out, flags };
}

/** Name to check for an npm install spec, or { skip } for git, paths and URLs. */
export function npmSpec(spec) {
  const s = String(spec).trim();
  if (!s) return null;
  if (s.startsWith("npm:")) return npmSpec(s.slice(4));
  if (/^(file|link|workspace|portal|git\+|git:|ssh:|github:|gitlab:|bitbucket:|gist:|https?:)/i.test(s) || /^[./~\\]/.test(s) || /\.(tgz|tar\.gz)$/i.test(s)) {
    return { skip: s };
  }
  const at = s.indexOf("@", s.startsWith("@") ? 1 : 0);
  const name = at === -1 ? s : s.slice(0, at);
  const version = at === -1 ? "" : s.slice(at + 1);
  if (version.startsWith("npm:")) return npmSpec(version.slice(4)); // alias@npm:target installs target
  if (!s.startsWith("@") && /^[\w.-]+@[\w-]+(\.[\w-]+)+:/.test(s)) return { skip: s }; // git@host.tld:user/repo
  if (!name.startsWith("@") && name.includes("/")) return { skip: s }; // github shorthand user/repo
  return { name };
}

/** Package that "npm create x" / "npm init x" installs: create-x, @scope/create-x or @scope/create. */
export function createPackage(spec) {
  const r = npmSpec(spec);
  if (!r || r.skip) return r;
  const n = r.name;
  if (n.startsWith("@")) {
    const slash = n.indexOf("/");
    return { name: slash === -1 ? `${n}/create` : `${n.slice(0, slash)}/create-${n.slice(slash + 1)}` };
  }
  return { name: `create-${n}` };
}

/**
 * Parse install commands. Returns { items, notes, unparsed }: items are
 * { ecosystem, name, source }, notes explain anything not checked, and unparsed lists
 * segments that look like installs but could not be read.
 */
export function parseInstallCommand(text) {
  const items = [];
  const notes = [];
  const unparsed = [];
  const add = (ecosystem, name) => items.push({ ecosystem, name, source: "command" });
  const addNpm = (spec, create = false) => {
    const r = create ? createPackage(spec) : npmSpec(spec);
    if (!r) return;
    if (r.skip) notes.push("a package from git, a path or a URL is not from the npm registry and was not checked");
    else add("npm", r.name);
  };
  const addPypi = (spec) => {
    const r = parsePep508(spec);
    if (!r) return;
    if (r.invalid) unparsed.push(`not a valid Python requirement: ${cleanText(spec, 60)}`);
    else if (r.skip) notes.push("a package from a URL or path is not from PyPI and was not checked");
    else add("pypi", r.name);
  };
  const pipNotes = (flags, src) => {
    for (const [flag, value] of flags) {
      if (["-i", "--index-url", "--extra-index-url", "--index", "--default-index", "--source", "-f", "--find-links"].includes(flag)) {
        notes.push(`"${src}": uses another package index; results below are for PyPI`);
      }
      if (flag === "-r" || flag === "--requirement") notes.push('a requirements file was not read; use "dependency-checker scan" for files');
      if (flag === "-e" || flag === "--editable") notes.push("an editable install was not checked");
      if ((flag === "--with" || flag === "--spec" || flag === "--from") && value) addPypi(value.split(",")[0]);
    }
  };

  for (const seg of tokenize(text)) {
    const w = stripPrefix(seg);
    if (!w.length) continue;
    const [tool, sub, ...rest] = w;
    const src = cleanText(w.slice(0, 2).join(" "), 40);
    let handled = true;

    if (tool === "npm" && ["install", "i", "in", "add", "isntall", "instal"].includes(sub)) {
      const { names, flags } = positional(rest, VALUE_FLAGS.npm);
      if (flags.some(([f]) => f === "--registry")) notes.push(`"${src}": uses a custom registry; results below are for the public npm registry`);
      names.forEach((n) => addNpm(n));
    } else if ((tool === "yarn" && sub === "add") || (tool === "yarn" && sub === "global" && rest[0] === "add")) {
      const { names } = positional(sub === "global" ? rest.slice(1) : rest, VALUE_FLAGS.yarn);
      names.forEach((n) => addNpm(n));
    } else if ((tool === "pnpm" || tool === "bun") && ["add", "install", "i"].includes(sub)) {
      const { names } = positional(rest, VALUE_FLAGS[tool]);
      names.forEach((n) => addNpm(n));
    } else if (["npm", "yarn", "pnpm", "bun"].includes(tool) && (sub === "create" || (tool === "npm" && sub === "init"))) {
      const { names } = positional(rest, VALUE_FLAGS.run);
      if (names.length) addNpm(names[0], true);
    } else if (tool === "npx" || tool === "bunx" || (tool === "npm" && sub === "exec") || ((tool === "pnpm" || tool === "yarn") && sub === "dlx") || (tool === "bun" && sub === "x")) {
      const args = tool === "npx" || tool === "bunx" ? w.slice(1) : rest;
      const { names, flags } = positional(args, VALUE_FLAGS.run);
      const pkgs = flags.filter(([f, v]) => (f === "-p" || f === "--package") && v).map(([, v]) => v);
      // "npx -p pkg command" installs pkg; plain "npx pkg" installs pkg.
      (pkgs.length ? pkgs : names.slice(0, 1)).forEach((n) => addNpm(n));
    } else if (/^pip[0-9.]*$/.test(tool) && sub === "install") {
      const { names, flags } = positional(rest, VALUE_FLAGS.pip);
      pipNotes(flags, src);
      names.forEach(addPypi);
    } else if (tool === "uv" && sub === "pip" && rest[0] === "install") {
      const { names, flags } = positional(rest.slice(1), VALUE_FLAGS.pip);
      pipNotes(flags, src);
      names.forEach(addPypi);
    } else if (tool === "uv" && sub === "tool" && (rest[0] === "install" || rest[0] === "run")) {
      const { names, flags } = positional(rest.slice(1), VALUE_FLAGS.pip);
      pipNotes(flags, src);
      const from = flags.some(([f]) => f === "--from");
      if (!from && names.length) addPypi(names[0]);
    } else if (tool === "uvx") {
      const { names, flags } = positional(w.slice(1), VALUE_FLAGS.pip);
      pipNotes(flags, src);
      const from = flags.some(([f]) => f === "--from");
      if (!from && names.length) addPypi(names[0]);
    } else if ((tool === "uv" && sub === "add") || (tool === "poetry" && sub === "add") || (tool === "pdm" && sub === "add") || (tool === "pipenv" && sub === "install")) {
      const { names, flags } = positional(rest, VALUE_FLAGS.pip);
      pipNotes(flags, src);
      names.forEach(addPypi);
    } else if (tool === "pipx" && (sub === "install" || sub === "run")) {
      const { names, flags } = positional(rest, VALUE_FLAGS.pip);
      pipNotes(flags, src);
      const fromSpec = flags.some(([f]) => f === "--spec");
      if (!fromSpec) (sub === "run" ? names.slice(0, 1) : names).forEach(addPypi);
    } else if (tool === "composer" && (sub === "require" || sub === "create-project" || (sub === "global" && rest[0] === "require"))) {
      const { names } = positional(sub === "global" ? rest.slice(1) : rest, VALUE_FLAGS.composer);
      const list = sub === "create-project" ? names.slice(0, 1) : names;
      for (const n of list) {
        const name = n.trim().split(/[\s:=]/)[0]; // "vendor/pkg:^3", "vendor/pkg ^3" (quoted)
        if (!name.includes("/")) continue; // a version constraint such as ^3.0, or php / ext-*
        add("composer", name);
      }
    } else {
      handled = false;
    }

    if (!handled && INSTALLER_HINT.test(seg.join(" "))) unparsed.push(cleanText(seg.slice(0, 3).join(" "), 60));
  }
  return { items, notes, unparsed };
}
