import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInstallCommand, tokenize } from "../src/commands.js";

const names = (text) => parseInstallCommand(text).items.map((i) => `${i.ecosystem}:${i.name}`);

test("tokenize handles quotes, chains and continuations", () => {
  assert.deepEqual(tokenize(`npm i "a b" 'c' && pip install x; composer require y/z`), [
    ["npm", "i", "a b", "c"],
    ["pip", "install", "x"],
    ["composer", "require", "y/z"],
  ]);
  assert.deepEqual(tokenize("pip install a \\\n  b"), [["pip", "install", "a", "b"]]);
  assert.deepEqual(tokenize("npm i a `\n b"), [["npm", "i", "a", "b"]]);
  assert.deepEqual(tokenize("echo hi | npm i x"), [["echo", "hi"], ["npm", "i", "x"]]);
});

test("npm family installers", () => {
  assert.deepEqual(names("npm install express lodash@4 @types/node@^22 -D"), ["npm:express", "npm:lodash", "npm:@types/node"]);
  assert.deepEqual(names("npm i --save-dev --prefix ./web vitest"), ["npm:vitest"]);
  assert.deepEqual(names("yarn add react react-dom"), ["npm:react", "npm:react-dom"]);
  assert.deepEqual(names("yarn global add serve"), ["npm:serve"]);
  assert.deepEqual(names("pnpm add -w zod"), ["npm:zod"]);
  assert.deepEqual(names("pnpm --filter web add zod"), [], "options before the subcommand are not supported");
  assert.deepEqual(names("bun add hono"), ["npm:hono"]);
  assert.deepEqual(names("npm install alias@npm:real-pkg@1"), ["npm:real-pkg"], "an alias installs its target");
  assert.deepEqual(names("npm.cmd install chalk"), ["npm:chalk"]);
  assert.deepEqual(names("npm install -w web left-pad"), ["npm:left-pad"], "npm -w takes a workspace name");
});

test("npx and dlx check the package that would run", () => {
  assert.deepEqual(names("npx create-vite@latest my-app"), ["npm:create-vite"]);
  assert.deepEqual(names("npx -p typescript tsc --init"), ["npm:typescript"]);
  assert.deepEqual(names("pnpm dlx shadcn init"), ["npm:shadcn"]);
  assert.deepEqual(names("bunx cowsay hi"), ["npm:cowsay"]);
});

test("npm specs that are not from the registry are noted, not checked", () => {
  const r = parseInstallCommand("npm i github:user/repo ./local.tgz user/repo https://x.test/a.tgz real-one");
  assert.deepEqual(r.items.map((i) => i.name), ["real-one"]);
  assert.equal(r.notes.length, 4);
});

test("npm --registry is noted", () => {
  const r = parseInstallCommand("npm i --registry https://npm.corp.test corp-ui");
  assert.deepEqual(r.items.map((i) => i.name), ["corp-ui"]);
  assert.match(r.notes[0], /custom registry/);
});

test("Python installers", () => {
  assert.deepEqual(names("pip install requests==2.32 'flask[async]>=3' numpy"), ["pypi:requests", "pypi:flask", "pypi:numpy"]);
  assert.deepEqual(names("pip3 install -U --user httpx"), ["pypi:httpx"]);
  assert.deepEqual(names("python -m pip install pandas"), ["pypi:pandas"]);
  assert.deepEqual(names("py -m pip install rich"), ["pypi:rich"]);
  assert.deepEqual(names("sudo PIP_X=1 pip install black"), ["pypi:black"]);
  assert.deepEqual(names("uv pip install ruff"), ["pypi:ruff"]);
  assert.deepEqual(names("uv add --dev pytest"), ["pypi:pytest"]);
  assert.deepEqual(names("poetry add --group dev mypy"), ["pypi:mypy"]);
  assert.deepEqual(names("pipx install httpie"), ["pypi:httpie"]);
  assert.deepEqual(names("pipx run cowsay hello"), ["pypi:cowsay"]);
  assert.deepEqual(names("pipenv install django"), ["pypi:django"]);
  assert.deepEqual(names("pdm add starlette"), ["pypi:starlette"]);
});

test("pip options with values and non-PyPI sources", () => {
  const r = parseInstallCommand("pip install -r requirements.txt -i https://pkgs.corp.test/simple -e ./lib git+https://x.test/r.git internal-lib");
  assert.deepEqual(r.items.map((i) => i.name), ["internal-lib"]);
  assert.ok(r.notes.some((n) => /another package index/.test(n)));
  assert.ok(r.notes.some((n) => /a requirements file was not read/.test(n)));
  assert.ok(r.notes.some((n) => /editable install/.test(n)));
  assert.ok(r.notes.some((n) => /from a URL or path is not from PyPI/.test(n)));
});

test("Composer", () => {
  assert.deepEqual(names("composer require monolog/monolog guzzlehttp/guzzle:^7.0 --dev"), ["composer:monolog/monolog", "composer:guzzlehttp/guzzle"]);
  assert.deepEqual(names("composer require symfony/console ^7.0 php ext-intl"), ["composer:symfony/console"]);
  assert.deepEqual(names("composer global require laravel/installer"), ["composer:laravel/installer"]);
  assert.deepEqual(names("composer create-project laravel/laravel blog"), ["composer:laravel/laravel"]);
  assert.deepEqual(names("composer.exe require a/b"), ["composer:a/b"]);
});

test("unrelated commands give nothing", () => {
  assert.deepEqual(names("git commit -m 'npm install x'"), []);
  assert.deepEqual(names("npm run build && npm test"), []);
  assert.deepEqual(names(""), []);
});
