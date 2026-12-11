# dependency-checker

Check that packages suggested by AI really exist on npm, PyPI and Packagist, catch look-alike names, and find deprecated or abandoned dependencies in a project.

```text
$ node src/cli.js check npm:express npm:lodahs pypi:reqeusts composer:swiftmailer/swiftmailer
dependency-checker 0.1.0: 4 packages (npm 2, PyPI 1, Packagist 1)

FAIL  npm       lodahs
      npm replaced this package with a security placeholder (it was removed, usually as malware)
      name is close to the popular "lodash" (one character different); make sure this is the package you want
FAIL  pypi      reqeusts
      not found on PyPI; the name may be invented (do not install it). Did you mean "requests"?
WARN  composer  swiftmailer/swiftmailer
      marked abandoned on Packagist; suggested replacement: symfony/mailer
      no release since 2021-10-18 (5.1 years ago); it may be abandoned
OK    npm       express

Result: 2 failed, 1 warning, 0 not verified, 1 ok, 0 skipped.
```

## Why dependency-checker

AI coding assistants sometimes suggest packages that do not exist. One study found that at least 5.2% of the packages suggested by commercial models, and 21.7% of those suggested by open-source models, did not exist ([Spracklen et al., 2024](https://arxiv.org/abs/2406.10279)). Attackers register such invented names and wait for someone to install them. This is called "slopsquatting". The same risk applies to names that differ from a popular package by one letter.

Separately, real projects keep dependencies that were deprecated or abandoned years ago.

dependency-checker looks up each name before you install it, and tells you which ones need a closer look:

- **Missing names.** The package is not on the registry, with a "did you mean" suggestion when the name is close to a popular package.
- **Look-alike names.** The name is close to a popular package (one or two letters, separators, look-alike characters such as `rn` and `m`, or an extra prefix such as `python-`).
- **Removed or blocked packages.** npm security placeholders, unpublished npm packages and quarantined PyPI projects.
- **Old or abandoned packages.** Deprecated, archived and abandoned packages, and packages with no release for two years.
- **Very new packages.** A first release less than 30 days ago deserves a second look.

It covers npm, PyPI and Composer (Packagist) in one tool, with no dependencies.

### What it never does

- It reads registry metadata only. It never downloads, installs or runs a package.
- It never reads `.npmrc`, `pip.conf`, `auth.json` or `.env`, and it sends no tokens or passwords.
- It does not report a package as OK when it could not get an answer. See [Unknown is not safe](#unknown-is-not-safe).

## Requirements

- [Node.js](https://nodejs.org/) 22 or newer.
- Git, to clone the repository.
- Network access to `registry.npmjs.org`, `api.npmjs.org`, `pypi.org` and `packagist.org`, or to the mirrors you set with `--registry`.

The code is written for Windows, macOS and Linux. The tests pass in CI on Ubuntu and Windows with Node.js 22 and 24; macOS was added to the CI matrix in 0.1.0. The live registries are not part of the tests (they use recorded answers and a local fake registry).

## Quick start

The package is not published to npm. Run it from a clone:

```bash
git clone https://github.com/malik7mb7/dependency-checker.git
cd dependency-checker
node src/cli.js check --cmd "pip install flask huggingface-cli"
```

Output:

```text
dependency-checker 0.1.0: 2 packages (PyPI 2)

FAIL  pypi      huggingface-cli
      not found on PyPI; the name may be invented (do not install it)
OK    pypi      flask

Result: 1 failed, 0 warnings, 0 not verified, 1 ok, 0 skipped.
```

The exit code is 1, because one package failed. The command-line tool is called `huggingface-cli`, but the package on PyPI is `huggingface-hub`.

The examples below use `node src/cli.js`. Run them from the cloned folder, or give the full path to `src/cli.js`.

## Usage

There are two commands:

| Command | What it checks |
|---|---|
| `check` | Names that you give: on the command line, inside an install command, or on standard input. |
| `scan` | The direct dependencies listed in a project's manifest files. |

### Check names

Give each name with an ecosystem prefix: `npm:`, `pypi:` (or `pip:`) and `composer:` (or `packagist:`). A version after the name is ignored.

```bash
node src/cli.js check npm:express@4 pypi:requests==2.32 composer:monolog/monolog
```

With `-e`, one ecosystem applies to every name without a prefix:

```bash
node src/cli.js check -e pypi requests flask numpy
```

With `-`, names are read from standard input, one per line. Text after `#` is ignored.

```bash
printf 'express\nlodash\n# from the chat\nreqeusts\n' | node src/cli.js check -e npm -
```

```text
dependency-checker 0.1.0: 3 packages (npm 3)

FAIL  npm       reqeusts
      not found on npm; the name may be invented (do not install it)
OK    npm       express
OK    npm       lodash

Result: 1 failed, 0 warnings, 0 not verified, 2 ok, 0 skipped.
```

### Check an install command

Paste the command that an assistant suggested into `--cmd`. The command is only read, never run. `--cmd` can be given more than once.

```bash
node src/cli.js check --cmd "npm install express lodahs && pip install reqeusts"
```

These commands are understood:

| Ecosystem | Commands |
|---|---|
| npm | `npm install` (also `i`, `add`), `yarn add`, `yarn global add`, `pnpm add`, `pnpm install`, `bun add`, `bun install`, the package that `npx`, `bunx`, `bun x`, `npm exec`, `pnpm dlx` and `yarn dlx` would fetch, and the `create-*` package behind `npm create`, `npm init <name>`, `yarn create`, `pnpm create` and `bun create` |
| PyPI | `pip install`, `pip3 install`, `python -m pip install`, `py -3.12 -m pip install`, `uv pip install`, `uv add`, `uv tool install`, `uv tool run`, `uvx`, `poetry add`, `pipx install`, `pipx run`, `pipenv install`, `pdm add` |
| Composer | `composer require`, `composer global require`, `composer create-project` |

Commands can be joined with `&&`, `||`, `;` or `|`, and can start with `sudo` (with its options), `env`, `VAR=value`, or the notebook prefixes `!` and `%`. Comments (`# ...`) and redirections (`> log.txt`, `2>&1`) are ignored. An alias such as `lodash@npm:other-name` is checked as `other-name`, the package that would be installed. Package specs from git, URLs, local paths and requirement files (`-r`) are not checked, and a note says so. A custom index or registry in the command (`--registry`, `--index-url`) is noted too, because the results are for the public registry.

If a part of the command looks like an install but cannot be read (for example `pnpm --filter web add zod` or `bash -c "pip install x"`), the run reports an error and ends with exit code 3, so its packages are never treated as checked.

### Scan a project

`scan` reads the manifest files in one folder (the current folder by default), or one manifest file that you name.

| File | What is read |
|---|---|
| `package.json` | `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies` |
| `requirements*.txt`, `requirements/*.txt` | Each requirement line, and `-r` includes inside the project |
| `pyproject.toml` | `project.dependencies`, `project.optional-dependencies`, `dependency-groups`, Poetry dependency tables and `tool.uv.sources` |
| `composer.json` | `require`, `require-dev` (not `php`, `ext-*` or `lib-*`) |

Subfolders are not searched. Dependencies from git, URLs, local paths and workspaces are listed as skipped.

For a small project with these three files:

```json
{
  "name": "my-app",
  "private": true,
  "dependencies": {
    "express": "^4.21.0",
    "request": "^2.88.2",
    "@acme/ui": "^1.0.0",
    "my-fork": "github:someone/my-fork"
  },
  "devDependencies": {
    "chalk": "^5.3.0"
  }
}
```

```text
flask>=3.0
reqeusts==2.32.0
```

```json
{
  "require": {
    "php": ">=8.1",
    "monolog/monolog": "^3.0",
    "swiftmailer/swiftmailer": "^6.3"
  }
}
```

the scan prints:

```text
$ node src/cli.js scan ./my-app --private @acme
dependency-checker 0.1.0: 9 packages (npm 5, PyPI 2, Packagist 2)

FAIL  pypi      reqeusts
      not found on PyPI; the name may be invented (do not install it). Did you mean "requests"?
WARN  composer  swiftmailer/swiftmailer
      marked abandoned on Packagist; suggested replacement: symfony/mailer
      no release since 2021-10-18 (5.1 years ago); it may be abandoned
WARN  npm       request
      latest version is deprecated: request has been deprecated, see https://github.com/request/request/issues/3142
      no release since 2020-02-11 (6.8 years ago); it may be abandoned
SKIP  npm       @acme/ui
      matches --private @acme; not checked against npm
SKIP  npm       my-fork
      installed from git or a URL, not from the npm registry
OK    composer  monolog/monolog
OK    npm       chalk
OK    npm       express
OK    pypi      flask

Result: 1 failed, 2 warnings, 0 not verified, 4 ok, 2 skipped.
```

`scan` checks the names in your manifests, not what is installed. It does not read lockfiles.

## What the results mean

Each package gets one status. The worst finding decides it.

| Status | Printed as | When | Examples |
|---|---|---|---|
| fail | `FAIL` | The package should not be installed as it is. | Not found on the registry; a name that can never be valid; an npm security placeholder (`lodahs`); all versions unpublished; a PyPI project in quarantine; a look-alike of a popular name that was first published less than 30 days ago |
| warn | `WARN` | The package exists, but needs a closer look. | Deprecated (`request`), archived on PyPI, abandoned on Packagist (`swiftmailer/swiftmailer`); no release for 2 years; first release less than 30 days ago; every file yanked; no files to install; a name close to a popular package (`expres`, close to `express`) |
| unknown | `UNKN` | The tool could not get a clear answer. | A timeout, a network error, HTTP 429 or 5xx after retries, HTTP 401 or 403, an answer that is not valid JSON, or "not found" for a project that uses a private index |
| skipped | `SKIP` | The package was not looked up. | It comes from git, a URL or a path (`my-fork`), or it matches `--private` (`@acme/ui`) |
| ok | `OK` | None of the checks found a problem. | `express`, `flask`, `monolog/monolog` |

OK means only that these checks found nothing. It does not mean the package is safe, free of vulnerabilities or well maintained.

A look-alike name is not reported when the package is clearly established: at least 50,000 weekly downloads on npm, at least 100,000 monthly downloads on Packagist, or at least 2 years old with at least 10 releases.

### Unknown is not safe

When a registry does not give a clear answer, the package is reported as "not verified", never as OK. This covers rate limits, timeouts, network errors, server errors, refused access (HTTP 401 and 403) and broken answers. It also covers a "not found" answer for a project that declares a private package source, because the package may live there.

A run with any unknown result, and no failure, exits with code 3. For example, with a timeout that is far too short:

```text
$ node src/cli.js check --timeout 1 npm:express
dependency-checker 0.1.0: 1 package (npm 1)

UNKN  npm       express
      not verified: no answer before the timeout

Result: 0 failed, 0 warnings, 1 not verified, 0 ok, 0 skipped.
Not verified does not mean safe: check those packages by hand or run again later.
```

Registry lookups that fail with HTTP 429, 500, 502, 503 or 504, a timeout or a network error are tried twice more. The wait is 1 second, then 2 seconds, or the time in the registry's `Retry-After` header, up to 30 seconds. Other statuses, such as 401, 403 or 501, are not retried. The npm download count is asked for once, without retries; if it fails, the package is judged without it.

A `200` answer counts only when it is the document for the name that was asked for and lists at least one version. An empty or unrelated answer, an answer larger than 64 MB, or a redirect to another host is reported as not verified.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | No failure, and every package that was looked up was verified. Warnings and skipped packages do not change this. |
| 1 | At least one failure. With `--strict`, a warning also gives 1. |
| 2 | Usage error, for example an unknown option, a missing ecosystem prefix, or no manifest found. |
| 3 | No failure, but at least one package could not be verified, a manifest could not be read, or `--cmd` gave no package name to check. |

## Options

| Option | Default | What it does |
|---|---|---|
| `-e`, `--ecosystem <name>` | | Ecosystem for names without a prefix: `npm`, `pypi` (`pip`), `composer` (`packagist`). |
| `--cmd <text>` | | Install command to read names from. Can be repeated. |
| `--json` | off | Prints JSON instead of text. |
| `--strict` | off | Exits with 1 on warnings too. |
| `--private <pattern>` | | Does not look up matching names. Can be repeated. See [Private packages](#private-packages-and-mirrors). |
| `--stale-years <n>` | `2` | Warns when the last release is older than this. |
| `--new-days <n>` | `30` | Warns when the first release is newer than this. |
| `--no-typosquat` | off | Does not compare names with popular packages. |
| `--registry <key>=<url>` | public registries | Uses another registry URL, without authentication. Can be repeated. |
| `--concurrency <n>` | `4` | Parallel requests, at most 10. |
| `--timeout <ms>` | `15000` | Time limit per request. |
| `--user-agent <text>` | `dependency-checker/0.1.0 (+https://github.com/malik7mb7/dependency-checker)` | User-Agent header to send. |
| `-h`, `--help` | | Shows the help text. |
| `-v`, `--version` | | Shows the version. |

Options with a value also accept the `--option=value` and `-e=value` forms.

## Private packages and mirrors

Every name that is looked up is sent to the public registry. Use `--private` for your own internal names. Matching names are not looked up and are listed as skipped.

| Pattern | Matches |
|---|---|
| `@acme` | Every npm package in the `@acme` scope |
| `npm:@acme/*` | The same, written out |
| `acme-*` | Names that start with `acme-`, in every ecosystem |
| `pypi:acme_*` | PyPI names that start with `acme_`, `acme-` or `acme.` (names are compared in their normalized form) |
| `composer:acme/*` | Every Composer package from the `acme` vendor |

`*` matches any text. Matching ignores case.

`scan` also notices private sources without opening any credential file:

- If a `.npmrc` file sits next to `package.json`, its contents are not read. Scoped npm packages that are not found on npm are reported as unknown, not as failed.
- If a requirements file or `pyproject.toml` names a package index other than PyPI, Python packages that are not found on PyPI are reported as unknown.
- If `composer.json` declares its own repositories, Composer packages that are not found on Packagist are reported as unknown.

`--registry` points the tool at a mirror that serves the same API as the public registry and needs no login. The keys are `npm`, `npm-downloads`, `pypi` and `composer`. For example:

```bash
node src/cli.js check --registry npm=https://npm-mirror.example.com npm:express
```

A PyPI mirror must serve the JSON form of the Simple API (PEP 691). Give its host root: the tool adds `/simple/<name>/`, so a URL that ends in `/simple` is refused. Only `http` and `https` URLs are accepted, and a URL with a user name, a password, a query (`?`) or a fragment (`#`) is refused. When an npm mirror is set, download counts are not fetched from the public `api.npmjs.org` unless you also set `npm-downloads`.

Registries that need a login or a token are not supported in version 0.1. Use `--private` for the packages they serve.

## JSON output

`--json` prints the full report. Exit codes are the same as for text output.

```text
$ node src/cli.js check --json pypi:reqeusts npm:express
```

```json
{
  "tool": "dependency-checker",
  "version": "0.1.0",
  "results": [
    {
      "ecosystem": "pypi",
      "name": "reqeusts",
      "sources": [
        "argument"
      ],
      "status": "fail",
      "findings": [
        {
          "code": "not_found",
          "level": "fail",
          "message": "not found on PyPI; the name may be invented (do not install it). Did you mean \"requests\"?",
          "didYouMean": "requests"
        }
      ]
    },
    {
      "ecosystem": "npm",
      "name": "express",
      "sources": [
        "argument"
      ],
      "status": "ok",
      "findings": [],
      "meta": {
        "latest": "5.3.0",
        "versions": 290,
        "firstRelease": "2010-12-29T19:38:25.450Z",
        "lastRelease": "2026-10-09T12:56:54.505Z"
      }
    }
  ],
  "summary": {
    "total": 2,
    "ok": 1,
    "warn": 0,
    "fail": 1,
    "unknown": 0,
    "skipped": 0
  },
  "notes": [],
  "errors": [],
  "exitCode": 1
}
```

`sources` says where a name came from: `argument`, `command`, or a manifest location such as `requirements.txt:2` or `package.json (dependencies)`. Each finding has a `code` for scripts:

| Level | Codes |
|---|---|
| fail | `not_found`, `invalid_name`, `unpublished`, `security_holding`, `quarantined`, `typosquat_suspect` (for a new package) |
| warn | `deprecated`, `archived`, `abandoned`, `project_status`, `no_files`, `all_yanked`, `new_package`, `stale`, `typosquat_suspect` |
| unknown | `timeout`, `network`, `rate_limited`, `server`, `auth`, `http`, `bad_response`, `not_found_private_source` |
| info | `private`, `not_registry`, `no_release_dates` |

## Use it in CI

The step below is an example for GitHub Actions. It has not been run as part of this project.

```yaml
# Example: fail the job when a dependency is missing, removed or a likely look-alike.
- uses: actions/setup-node@v5
  with:
    node-version: 22
- name: Check direct dependencies
  run: |
    git clone --depth 1 --branch v0.1.0 https://github.com/malik7mb7/dependency-checker.git "$RUNNER_TEMP/dependency-checker"
    node "$RUNNER_TEMP/dependency-checker/src/cli.js" scan . --private @acme --user-agent "acme-ci (ops@example.com)"
```

`--branch v0.1.0` pins the job to a released version; change the tag when you update. By design, exit code 3 also fails the step, because an unverified package is not a safe package. If you prefer to let a registry outage pass and review it later, accept code 3 in your script and keep the job log.

## Library API

The same checks are available from JavaScript. Types are in [src/index.d.ts](src/index.d.ts). Import from the `src/index.js` file of your clone:

```js
import { checkPackages, exitCodeFor, parseInstallCommand } from "./dependency-checker/src/index.js";

const { items } = parseInstallCommand("npm install express lodahs");
const report = await checkPackages(items, { private: ["@acme"] });

for (const r of report.results) {
  console.log(r.status, r.name, r.findings.map((f) => f.code).join(", "));
}
console.log("exit code:", exitCodeFor(report.summary));
```

Output:

```text
ok express 
fail lodahs security_holding, typosquat_suspect
exit code: 1
```

The module also exports `scanProject`, `similarPopular`, `normalizeName`, `invalidReason`, `ecosystemOf`, `DEFAULTS`, `DEFAULT_REGISTRIES`, `ECOSYSTEMS` and `VERSION`. `checkPackages` accepts the same settings as the command line (`staleYears`, `newDays`, `concurrency`, `timeout`, `typosquat`, `private`, `registries`, `userAgent`), and a `fetch` function of your own.

## Limits

- **Direct dependencies only.** Lockfiles and transitive dependencies are not read.
- **No vulnerability lookups.** It does not check CVEs or security advisories. Use `npm audit`, `pip-audit` or `composer audit` for that.
- **Heuristics can be wrong both ways.** A package with no release for two years may be finished and stable. A look-alike name may be a real, unrelated package, and a harmful package may have a name that the checks do not catch.
- **The popular lists are curated and not complete.** Look-alikes are found only for names on the bundled lists in [src/popular.js](src/popular.js). Being on a list does not mean a package is safe.
- **PyPI has no official download counts.** For PyPI, an established package is recognized by its age and number of releases only.
- **Packagist asks clients for a contact.** Packagist asks API clients to send a User-Agent with contact details. The default User-Agent names this project. For regular or automated use, set your own with `--user-agent "name (you@example.com)"`.
- **Three ecosystems.** npm, PyPI and Packagist only. crates.io, Go, RubyGems and Maven are not covered.
- **Authenticated private registries are not supported** in version 0.1.
- **Dependency confusion is not detected.** If an internal package name is also claimed on the public registry, the public package is what the tool checks, and it may look fine. Mark internal names with `--private`, and configure your package manager to fetch them only from your own registry.
- **Overrides and resolutions are not read.** `overrides` (npm), `resolutions` (Yarn) and `pnpm.overrides` in `package.json` can swap in other packages; those are not checked.
- **Symbolic links are not followed.** A manifest or `-r` include that is a symbolic link, or that points outside the project folder, is not read and is reported as an error.
- **Names are sent to the registries.** Each looked-up name is sent to the public registry, or to your `--registry` mirror. Use `--private` for names that should stay internal.

## FAQ

### Is this related to OWASP Dependency-Check?

No. [OWASP Dependency-Check](https://owasp.org/www-project-dependency-check/) finds known vulnerabilities (CVEs) in dependencies. dependency-checker checks that names exist, looks for imitations of popular names, and finds deprecated or abandoned packages. The two answer different questions and can be used together.

### How does it compare to similar tools?

Other tools cover parts of the same ground. Choose by what you need.

| Tool | Approach |
|---|---|
| dependency-checker | Node.js, no dependencies. npm, PyPI and Packagist. Checks names, install commands and manifests; also deprecated and abandoned packages. Reports unknown answers as not verified. |
| [slopcheck](https://pypi.org/project/slopcheck/) | Python. Checks names on PyPI, npm, crates.io, Go, RubyGems and Maven, with JSON output. No Packagist. |
| [npq](https://github.com/lirantal/npq) | Audits npm packages before install, including a typosquatting check. npm only. |
| [Socket](https://socket.dev/features/cli) | A commercial service with a CLI. It analyzes package behavior and gives "did you mean" typosquat alerts. Full use needs an account. |

dependency-checker is not the only tool of its kind. Its focus is one small tool for npm, PyPI and Composer that never reports an unanswered lookup as OK.

### Does it install or run anything?

No. It sends HTTP GET requests for JSON metadata only. It never downloads package files, never runs install scripts and never runs the commands you pass to `--cmd`.

### Why is a package that exists marked as WARN?

Usually because it is deprecated, abandoned, has had no release for a long time, or has a name close to a popular package. The message under the name gives the reason. Change the limits with `--stale-years` and `--new-days`, or turn off the name comparison with `--no-typosquat`.

### Why did a run end with exit code 3?

At least one package could not be verified, a manifest could not be read, or `--cmd` contained no package name. Run again later, check the package by hand, or lower `--concurrency` if the registry rate-limited you.

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you start, and see [CHANGELOG.md](CHANGELOG.md) for what changed. For security problems, follow [SECURITY.md](SECURITY.md).

The tests use recorded registry answers and a local fake registry. They block every other network request:

```bash
npm test
```

## License

MIT. See [LICENSE](LICENSE).

Made by [malik7mb7](https://malik7mb7.com/en/).
