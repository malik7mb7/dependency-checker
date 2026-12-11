import "./helpers.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ECOSYSTEMS,
  ecosystemOf,
  editDistance,
  invalidReason,
  isPopular,
  normalizeName,
  popularElsewhere,
  similarPopular,
} from "../src/names.js";
import { POPULAR } from "../src/popular.js";

test("ecosystem aliases", () => {
  assert.equal(ecosystemOf("pip"), "pypi");
  assert.equal(ecosystemOf("Packagist"), "composer");
  assert.equal(ecosystemOf("npm"), "npm");
  assert.equal(ecosystemOf("cargo"), null);
});

test("normalizeName follows each registry", () => {
  assert.equal(normalizeName("pypi", "Python_Dateutil"), "python-dateutil");
  assert.equal(normalizeName("pypi", "zope.interface"), "zope-interface");
  assert.equal(normalizeName("pypi", "a__-.b"), "a-b");
  assert.equal(normalizeName("composer", "Monolog/Monolog"), "monolog/monolog");
  assert.equal(normalizeName("npm", "@Scope/Name"), "@Scope/Name");
});

test("invalidReason rejects names that cannot exist", () => {
  assert.equal(invalidReason("npm", "express"), null);
  assert.equal(invalidReason("npm", "@types/node"), null);
  assert.match(invalidReason("npm", "../etc/passwd"), /not a valid npm/);
  assert.match(invalidReason("npm", "has space"), /not a valid npm/);
  assert.match(invalidReason("npm", "a".repeat(215)), /214/);
  assert.match(invalidReason("pypi", "a".repeat(215)), /214/);
  assert.match(invalidReason("npm", ""), /empty/);
  assert.equal(invalidReason("pypi", "pdfminer.six"), null);
  assert.match(invalidReason("pypi", "-bad"), /PEP 508/);
  assert.match(invalidReason("pypi", "bad name"), /PEP 508/);
  assert.equal(invalidReason("composer", "monolog/monolog"), null);
  assert.equal(invalidReason("composer", "squizlabs/php_codesniffer"), null);
  assert.match(invalidReason("composer", "monolog"), /vendor\/package/);
  assert.match(invalidReason("composer", "a/b/../c"), /not a valid Composer/);
  assert.match(invalidReason("cargo", "x"), /unknown ecosystem/);
});

test("editDistance counts swaps as one edit", () => {
  assert.equal(editDistance("lodash", "lodash"), 0);
  assert.equal(editDistance("lodash", "lodahs"), 1);
  assert.equal(editDistance("requests", "reqeusts"), 1);
  assert.equal(editDistance("kitten", "sitting"), 3);
  assert.equal(editDistance("abc", "abcdefgh", 2), 3, "stops early past the limit");
});

test("similarPopular finds look-alikes and says why", () => {
  assert.deepEqual(similarPopular("npm", "lodahs"), { name: "lodash", reason: "one character different" });
  assert.equal(similarPopular("npm", "expresss").name, "express");
  assert.equal(similarPopular("npm", "react_dom").name, "react-dom");
  assert.equal(similarPopular("npm", "node-axios").name, "axios");
  assert.equal(similarPopular("pypi", "reqeusts").name, "requests");
  assert.equal(similarPopular("pypi", "python-requests").name, "requests");
  assert.equal(similarPopular("pypi", "fiask").name, "flask", "look-alike i/l");
  assert.equal(similarPopular("pypi", "beautifulsoup").name, "beautifulsoup4");
  assert.equal(similarPopular("composer", "monolog/monologg").name, "monolog/monolog");
  assert.equal(similarPopular("composer", "guzzlehttp/guzle").name, "guzzlehttp/guzzle");
  assert.equal(similarPopular("npm", "create-react-ap").name, "create-react-app");
});

test("similarPopular stays quiet for popular names and unrelated names", () => {
  assert.equal(similarPopular("npm", "express"), null);
  assert.equal(similarPopular("npm", "react-dom"), null);
  assert.equal(similarPopular("pypi", "Requests"), null, "case and separators are normalized first");
  assert.equal(similarPopular("npm", "my-totally-unrelated-tool"), null);
  assert.equal(similarPopular("npm", "ab"), null, "very short names are not compared by distance");
  assert.equal(similarPopular("composer", "acme/billing"), null);
});

test("popularElsewhere spots a name from another ecosystem", () => {
  assert.deepEqual(popularElsewhere("npm", "requests"), ["pypi"]);
  assert.deepEqual(popularElsewhere("pypi", "lodash"), ["npm"]);
  assert.deepEqual(popularElsewhere("npm", "some-unknown-name"), []);
});

test("popular lists are valid, normalized and without duplicates", () => {
  for (const eco of ECOSYSTEMS) {
    const list = POPULAR[eco];
    assert.ok(list.length >= 90, `${eco} list is not tiny`);
    const seen = new Set();
    for (const n of list) {
      assert.equal(invalidReason(eco, n), null, `${eco}:${n} is a valid name`);
      const k = normalizeName(eco, n);
      assert.ok(!seen.has(k), `${eco}:${n} is listed once`);
      seen.add(k);
      assert.ok(isPopular(eco, n));
    }
  }
});

test("names inherited from Object are not ecosystems", () => {
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) assert.equal(ecosystemOf(name), null, name);
});
