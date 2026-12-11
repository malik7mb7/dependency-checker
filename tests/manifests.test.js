import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyNpmSpec, parsePep508, scanProject } from "../src/manifests.js";
import { parseToml } from "../src/toml.js";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "depcheck-"));
  for (const [name, content] of Object.entries(files)) {
    const p = join(dir, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}
const pick = (items) => items.map((i) => `${i.ecosystem}:${i.name}${i.skip ? " (skip)" : ""}${i.privateHint ? " (private?)" : ""}`);

test("classifyNpmSpec", () => {
  assert.deepEqual(classifyNpmSpec("a", "^1.0.0"), { name: "a" });
  assert.deepEqual(classifyNpmSpec("a", "npm:real@^2"), { name: "real" });
  assert.deepEqual(classifyNpmSpec("a", "npm:@s/real@^2"), { name: "@s/real" });
  assert.ok(classifyNpmSpec("a", "file:../a").skip);
  assert.ok(classifyNpmSpec("a", "workspace:*").skip);
  assert.ok(classifyNpmSpec("a", "github:user/a").skip);
  assert.ok(classifyNpmSpec("a", "git+https://x.test/a.git").skip);
  assert.ok(classifyNpmSpec("a", "user/a#main").skip);
  assert.ok(classifyNpmSpec("a", "https://x.test/a.tgz").skip);
  assert.deepEqual(classifyNpmSpec("a", "1.0.0 - 2.0.0"), { name: "a" });
  assert.deepEqual(classifyNpmSpec("a", { weird: true }), { name: "a" });
});

test("parsePep508", () => {
  assert.deepEqual(parsePep508("requests>=2"), { name: "requests" });
  assert.deepEqual(parsePep508("Flask[async] ; python_version >= '3.9'"), { name: "Flask" });
  assert.deepEqual(parsePep508("pdfminer.six==2024.1"), { name: "pdfminer.six" });
  assert.deepEqual(parsePep508("pkg @ https://x.test/pkg.whl"), { name: "pkg", skip: "installed from a direct URL, not from PyPI" });
  assert.equal(parsePep508("https://x.test/a.whl").skip, "installed from a URL or path, not from PyPI");
  assert.equal(parsePep508("git+https://x.test/r.git#egg=thing").name, "thing");
  assert.ok(parsePep508("good name").invalid);
  assert.equal(parsePep508("  "), null);
});

test("package.json: all dependency fields, aliases and non-registry specs", () => {
  const dir = project({
    "package.json": {
      dependencies: { express: "^5", alias: "npm:left-pad@1", local: "file:../x" },
      devDependencies: { vitest: "^2", fromgit: "github:u/r" },
      optionalDependencies: { fsevents: "*" },
      peerDependencies: { react: ">=18" },
    },
  });
  try {
    const r = scanProject(dir);
    assert.deepEqual(pick(r.items), ["npm:express", "npm:left-pad", "npm:local (skip)", "npm:vitest", "npm:fromgit (skip)", "npm:fsevents", "npm:react"]);
    assert.equal(r.items[0].source, "package.json (dependencies)");
    assert.deepEqual(r.files, ["package.json"]);
    assert.deepEqual(r.errors, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a .npmrc is never opened, but makes scoped misses unknown", () => {
  const dir = project({ "package.json": { dependencies: { "@corp/ui": "1", chalk: "5" } }, ".npmrc": "THIS FILE MUST NOT BE READ" });
  try {
    const r = scanProject(dir);
    assert.deepEqual(pick(r.items), ["npm:@corp/ui (private?)", "npm:chalk"]);
    assert.match(r.notes[0], /\.npmrc file exists next to it and was not read/);
    assert.ok(!JSON.stringify(r).includes("MUST NOT"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requirements files: options, includes, URLs, markers and private indexes", () => {
  const dir = project({
    "requirements.txt": [
      "# app",
      "requests==2.32.3  # pinned",
      "Flask[async]>=3 ; python_version >= '3.10'",
      "-r requirements/base.txt",
      "-c constraints.txt",
      "-e ./local",
      "numpy \\",
      "  >=2",
      "pkg @ https://x.test/pkg.whl",
      "./wheels/thing.whl",
      "--extra-index-url https://pkgs.corp.test/simple",
      "-r ../outside.txt",
      "",
    ].join("\n"),
    "requirements/base.txt": "urllib3\n-r ../requirements.txt\n",
    "requirements-dev.txt": "pytest\n--index-url https://pypi.org/simple\n",
  });
  try {
    const r = scanProject(dir);
    assert.deepEqual(pick(r.items), [
      "pypi:pytest (private?)",
      "pypi:requests (private?)",
      "pypi:Flask (private?)",
      "pypi:urllib3 (private?)",
      "pypi:numpy (private?)",
      "pypi:pkg (skip) (private?)",
    ]);
    assert.equal(r.items[1].source, "requirements.txt:2");
    assert.equal(r.items[3].source, "requirements/base.txt:1");
    assert.ok(r.notes.some((n) => /requirements\.txt:6: an editable install was not checked/.test(n)));
    assert.ok(r.notes.some((n) => /requirements\.txt:10: a requirement from a URL or path/.test(n)));
    assert.ok(r.errors.some((n) => /requirements\.txt:12: an included file is outside the project/.test(n)));
    assert.ok(!JSON.stringify(r).includes("wheels/thing"), "raw lines are not echoed");
    assert.ok(r.notes.some((n) => /uses a package index other than PyPI/.test(n)));
    assert.deepEqual(r.files, ["requirements-dev.txt", "requirements.txt", "requirements/base.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requirements pointing only at pypi.org are not private", () => {
  const dir = project({ "requirements.txt": "-i https://pypi.org/simple\nrich\n" });
  try {
    assert.deepEqual(pick(scanProject(dir).items), ["pypi:rich"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a broken line in requirements is an error that names the line, not its text", () => {
  const dir = project({ "requirements.txt": "good-one\nbad name here\n" });
  try {
    const r = scanProject(dir);
    assert.deepEqual(pick(r.items), ["pypi:good-one"]);
    assert.deepEqual(r.errors, ["requirements.txt:2: this line is not a valid requirement and was not checked"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pyproject.toml: PEP 621, dependency groups, Poetry and uv sources", () => {
  const dir = project({
    "pyproject.toml": `
[project]
name = "demo"
dependencies = [
  "httpx>=0.27",   # comment
  'rich',
  "local @ file:///tmp/local",
]

[project.optional-dependencies]
docs = ["mkdocs"]

[dependency-groups]
dev = ["pytest", { include-group = "lint" }]
lint = ["ruff"]

[tool.poetry.dependencies]
python = "^3.11"
django = "^5"
mylib = { git = "https://x.test/mylib.git" }
corp = { version = "^1", source = "corp" }

[tool.poetry.group.test.dependencies]
hypothesis = "*"

[[tool.poetry.source]]
name = "corp"
url = "https://pkgs.corp.test/simple"

[tool.uv.sources]
rich = { git = "https://x.test/rich.git" }
httpx = { index = "corp" }
`,
  });
  try {
    const r = scanProject(dir);
    assert.deepEqual(pick(r.items), [
      "pypi:httpx (private?)",
      "pypi:rich (skip) (private?)",
      "pypi:local (skip) (private?)",
      "pypi:mkdocs (private?)",
      "pypi:pytest (private?)",
      "pypi:ruff (private?)",
      "pypi:django (private?)",
      "pypi:mylib (skip) (private?)",
      "pypi:corp (private?)",
      "pypi:hypothesis (private?)",
    ]);
    assert.equal(r.items[0].privateHint, "pyproject.toml assigns it to a custom index");
    assert.equal(r.items[8].privateHint, "pyproject.toml assigns it to a custom package source");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("composer.json: platform packages are ignored; custom repositories make misses unknown", () => {
  const plain = project({ "composer.json": { require: { php: ">=8.1", "ext-json": "*", "lib-icu": "*", "composer-plugin-api": "^2", "monolog/monolog": "^3" }, "require-dev": { "phpunit/phpunit": "^11" } } });
  const custom = project({ "composer.json": { repositories: [{ type: "vcs", url: "https://git.corp.test/x.git" }], require: { "corp/x": "^1" } } });
  const off = project({ "composer.json": { repositories: { "packagist.org": false }, require: { "a/b": "1" } } });
  try {
    assert.deepEqual(pick(scanProject(plain).items), ["composer:monolog/monolog", "composer:phpunit/phpunit"]);
    const c = scanProject(custom).items[0];
    assert.equal(c.privateHint, "composer.json declares custom repositories");
    assert.match(scanProject(off).items[0].privateHint, /turns Packagist off/);
  } finally {
    for (const d of [plain, custom, off]) rmSync(d, { recursive: true, force: true });
  }
});

test("broken manifests are reported as errors, others still read", () => {
  const dir = project({ "package.json": "{ not json", "composer.json": { require: { "a/b": "1" } }, "pyproject.toml": "[project\n" });
  try {
    const r = scanProject(dir);
    assert.deepEqual(pick(r.items), ["composer:a/b"]);
    assert.equal(r.errors.length, 2);
    assert.match(r.errors.join("\n"), /package\.json/);
    assert.match(r.errors.join("\n"), /pyproject\.toml: unclosed table header/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scanning one file, a missing path and an unsupported file", () => {
  const dir = project({ "requirements-ci.txt": "black\n", "notes.md": "x" });
  try {
    assert.deepEqual(pick(scanProject(join(dir, "requirements-ci.txt")).items), ["pypi:black"]);
    assert.throws(() => scanProject(join(dir, "nope")), /Not found/);
    assert.match(scanProject(join(dir, "notes.md")).errors[0], /not a supported manifest/);
    assert.deepEqual(scanProject(join(dir)).files, ["requirements-ci.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseToml basics", () => {
  const t = parseToml(`
# c
a = 1
b = "x\\ty"
c = 'raw\\n'
d = [1, [2, 3], ]
e = { f = true, "g.h" = "i" }
j.k = "dotted"
m = """
multi
line"""
[t."quoted key"]
z = 2024-01-01
[[arr]]
n = 1
[[arr]]
n = 2
[arr.sub]
o = 3
`);
  assert.equal(t.a, 1);
  assert.equal(t.b, "x\ty");
  assert.equal(t.c, "raw\\n");
  assert.deepEqual(t.d, [1, [2, 3]]);
  assert.deepEqual({ ...t.e }, { f: true, "g.h": "i" });
  assert.equal(Object.getPrototypeOf(t.e), null, "tables have no prototype");
  assert.equal(t.j.k, "dotted");
  assert.equal(t.m, "multi\nline");
  assert.equal(t.t["quoted key"].z, "2024-01-01");
  assert.deepEqual(JSON.parse(JSON.stringify(t.arr)), [{ n: 1 }, { n: 2, sub: { o: 3 } }]);
  assert.throws(() => parseToml('a = "open'), /unclosed string/);
  assert.throws(() => parseToml("a = [1 2]"), /expected , or \]/);
  assert.throws(() => parseToml("a = 1 b"), /end of line/);
});
