# Changelog

All notable changes to dependency-checker are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-11

### Added

- `dependency-checker check` for package names (`npm:`, `pypi:`, `composer:`), install commands (`--cmd`) and standard input.
- `dependency-checker scan` for `package.json`, `requirements*.txt`, `pyproject.toml` and `composer.json` (direct dependencies).
- Checks: missing names with "did you mean", invalid names, look-alikes of popular packages, npm security placeholders and unpublished packages, PyPI quarantined, archived and deprecated projects, yanked files, Packagist abandoned packages, new packages and packages with no recent release.
- Registry errors, rate limits (with `Retry-After`), timeouts and refused access are reported as "not verified" (exit code 3), never as OK.
- `--private`, `--registry`, `--json`, `--strict`, `--stale-years`, `--new-days`, `--no-typosquat`, `--concurrency`, `--timeout` and `--user-agent` options.
- A small library API with TypeScript types.
- Safety limits: symbolic-link manifests and includes outside the project are refused, TOML keys such as `__proto__` are rejected, registry answers must describe the requested package, redirects stay on the same host, answers over 64 MB are refused, and control characters from registries are removed from the report.
- Install commands: `sudo` options, `env`, notebook `!`/`%`, `py -3.12 -m pip`, `npm create`, `uvx`, `uv tool`, `bun x`, `name@npm:target` aliases, comments and redirections; install-looking parts that cannot be read end with exit code 3.
- Ecosystem names are looked up only among the real aliases, so `constructor:foo` or `--registry __proto__=...` is a usage error (exit 2), and `ecosystemOf("constructor")` returns `null`.
- Only npm's `0.0.x-security` versions, or the "security holding package" description, count as a security placeholder; a real prerelease such as `2.0.0-security` does not.
- The CI example in the README pins the clone to the release tag.
- CI runs on Ubuntu, Windows and macOS. The shared README checker reads files that start with a byte order mark and checks `<a href>` links.
