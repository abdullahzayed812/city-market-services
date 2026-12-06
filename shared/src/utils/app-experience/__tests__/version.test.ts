import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { compareVersions, isVersionBelowMinimum, parseVersion } from "../version.js";

describe("parseVersion", () => {
  test("fills missing parts with 0 (today's Android versionName is '1.0')", () => {
    assert.equal(parseVersion("1")?.normalized, "1.0.0");
    assert.equal(parseVersion("1.0")?.normalized, "1.0.0");
    assert.equal(parseVersion("1.2.3")?.normalized, "1.2.3");
  });

  test("trims whitespace and accepts a leading v", () => {
    assert.equal(parseVersion("  2.4.1 ")?.normalized, "2.4.1");
    assert.equal(parseVersion("v2.4.1")?.normalized, "2.4.1");
    assert.equal(parseVersion("V2.4")?.normalized, "2.4.0");
  });

  test("keeps the pre-release and drops build metadata", () => {
    assert.equal(parseVersion("1.2.3-beta.1+build.77")?.normalized, "1.2.3-beta.1");
    assert.deepEqual(parseVersion("1.2.3-rc.2")?.prerelease, ["rc", "2"]);
    assert.equal(parseVersion("1.2.3+42")?.normalized, "1.2.3");
  });

  test("leading zeros in numeric parts are read as numbers", () => {
    assert.equal(parseVersion("01.002.3")?.normalized, "1.2.3");
  });

  for (const bad of [
    undefined,
    null,
    "",
    "   ",
    "abc",
    "1.2.3.4",
    "1..2",
    ".1",
    "1.",
    "1.2.x",
    "1.2.3-",
    "1.2.3+",
    "1.2.3-beta..1",
    "-1.0.0",
    "1.0.0 beta",
    "１.０", // full-width digits
    "99999999999999999999.0.0", // beyond safe integers
    "1." + "1".repeat(80), // too long
  ] as unknown[]) {
    test(`invalid → null: ${JSON.stringify(bad)}`, () => assert.equal(parseVersion(bad), null));
  }

  test("non-string input → null", () => {
    assert.equal(parseVersion(1 as unknown), null);
    assert.equal(parseVersion(1.5 as unknown), null);
    assert.equal(parseVersion({} as unknown), null);
    assert.equal(parseVersion(["1.0"] as unknown), null);
  });
});

describe("compareVersions", () => {
  const cases: Array<[string, string, -1 | 0 | 1]> = [
    ["1.10.0", "1.9.9", 1],
    ["1.9.9", "1.10.0", -1],
    ["2.0.0", "1.99.99", 1],
    ["1.0.10", "1.0.9", 1],
    ["1.0", "1.0.0", 0],
    ["1", "1.0.0", 0],
    ["1.0.0", "1.0.1", -1],
    ["10.0.0", "9.0.0", 1],
    ["v1.2.3", "1.2.3", 0],
    ["01.2.3", "1.2.3", 0],
    // semver precedence for pre-releases
    ["1.0.0-alpha", "1.0.0", -1],
    ["1.0.0", "1.0.0-rc.1", 1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
    ["1.0.0-alpha.beta", "1.0.0-beta", -1],
    ["1.0.0-beta", "1.0.0-beta.2", -1],
    ["1.0.0-beta.2", "1.0.0-beta.11", -1],
    ["1.0.0-beta.11", "1.0.0-rc.1", -1],
    ["1.0.0-rc.1", "1.0.0", -1],
    ["1.0.0-rc.01", "1.0.0-rc.1", 0],
    ["1.0.0-rc.99999999999999999999", "1.0.0-rc.100000000000000000000", -1],
    ["0.9.9", "1.0.0-alpha", -1],
    // build metadata is ignored
    ["1.0.0+1", "1.0.0+2", 0],
    ["1.0.0-rc.1+abc", "1.0.0-rc.1", 0],
  ];
  for (const [a, b, expected] of cases) {
    test(`${a} vs ${b} → ${expected}`, () => {
      assert.equal(compareVersions(a, b), expected);
      assert.equal(compareVersions(b, a), (expected === 0 ? 0 : -expected) as -1 | 0 | 1);
    });
  }

  test("missing or invalid on either side → null (unknown)", () => {
    assert.equal(compareVersions(undefined, "1.0.0"), null);
    assert.equal(compareVersions("1.0.0", null), null);
    assert.equal(compareVersions("garbage", "1.0.0"), null);
    assert.equal(compareVersions("1.0.0", "1.2.3.4"), null);
    assert.equal(compareVersions("", ""), null);
  });
});

describe("isVersionBelowMinimum (fail open)", () => {
  test("true only when both are valid and the client is strictly below", () => {
    assert.equal(isVersionBelowMinimum("1.9.9", "1.10.0"), true);
    assert.equal(isVersionBelowMinimum("1.10.0", "1.10.0"), false);
    assert.equal(isVersionBelowMinimum("1.10.1", "1.10.0"), false);
    assert.equal(isVersionBelowMinimum("2.0.0-beta.1", "2.0.0"), true);
  });

  test("unknown client or minimum → false", () => {
    assert.equal(isVersionBelowMinimum(undefined, "9.0.0"), false);
    assert.equal(isVersionBelowMinimum("nonsense", "9.0.0"), false);
    assert.equal(isVersionBelowMinimum("1.0.0", null), false);
    assert.equal(isVersionBelowMinimum("1.0.0", "bad"), false);
  });
});
