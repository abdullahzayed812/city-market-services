import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { secretProblem, duplicateSecretNames, assertSecrets, requireSecretFromEnv, SecretConfigError, KNOWN_PUBLIC_SECRETS, MIN_SECRET_LENGTH } from "../secret-validation.js";

const strong = () => randomBytes(48).toString("base64url");

describe("secretProblem", () => {
  test("generated secrets (as rotate-secrets makes them) are accepted", () => {
    for (let i = 0; i < 500; i++) assert.equal(secretProblem(strong()), null);
    assert.equal(secretProblem(randomBytes(32).toString("hex")), null);
  });

  test("missing, empty and whitespace-only", () => {
    for (const v of [undefined, null, "", " ", "\t\n "]) assert.equal(secretProblem(v), "missing");
  });

  test("surrounding whitespace (a copy-paste error) is not silently trimmed", () => {
    assert.equal(secretProblem(` ${strong()}`), "surrounding_whitespace");
    assert.equal(secretProblem(`${strong()}\r`), "surrounding_whitespace");
  });

  test("known public values, case-insensitively", () => {
    for (const v of KNOWN_PUBLIC_SECRETS) {
      assert.equal(secretProblem(v), "known_public_value");
      assert.equal(secretProblem(v.toUpperCase()), "known_public_value");
    }
  });

  test("placeholders, whatever their length", () => {
    for (const v of [
      "change_me_jwt_access_secret",
      "CHANGE-ME-0123456789abcdefghijklmnopqrstuvwxyz",
      "change_this_in_production",
      "REPLACE_WITH_GENERATED_SECRET",
      "replace-me-with-a-long-random-value-0123456789",
      "your_secret_key_0123456789abcdefghijklmnopqrstuv",
      "placeholder-0123456789abcdefghijklmnopqrstuvwxyz",
      "<64 random characters, generated per environment>",
      "${JWT_ACCESS_SECRET_PROVIDED_BY_THE_DEPLOYMENT_TOOL}",
      "__NOT_A_REAL_SECRET_0123456789abcdefghijklmnopq__",
      "dummy-secret-0123456789abcdefghijklmnopqrstuvwxyz",
    ]) {
      assert.equal(secretProblem(v), "placeholder", v);
    }
  });

  test("too short and low entropy", () => {
    assert.equal(secretProblem(strong().slice(0, MIN_SECRET_LENGTH - 1)), "too_short");
    assert.equal(secretProblem(strong().slice(0, MIN_SECRET_LENGTH)), null);
    assert.equal(secretProblem("a".repeat(100)), "low_entropy");
    assert.equal(secretProblem("0123456789".repeat(5)), "low_entropy");
  });
});

describe("duplicates and assertions", () => {
  test("duplicateSecretNames groups names, ignores empty values", () => {
    const s = strong();
    assert.deepEqual(duplicateSecretNames([["A", s], ["B", strong()], ["C", s], ["D", ""], ["E", ""]]), [["A", "C"]]);
  });

  test("assertSecrets reports every problem by name and never includes a value", () => {
    const shared = strong();
    const bad = "change_me_value_that_must_not_appear_anywhere";
    try {
      assertSecrets([["A", shared], ["B", shared], ["C", bad], ["D", undefined]]);
      assert.fail("should throw");
    } catch (e) {
      assert.ok(e instanceof SecretConfigError);
      assert.deepEqual(e.problems, ["C (placeholder)", "D (missing)", "A == B (shared_value)"]);
      assert.ok(!e.message.includes(shared) && !e.message.includes(bad));
    }
  });

  test("requireSecretFromEnv returns a good value and refuses a bad one", () => {
    const s = strong();
    assert.equal(requireSecretFromEnv("X", { X: s }), s);
    assert.throws(() => requireSecretFromEnv("X", {}), /X \(missing\)/);
    assert.throws(() => requireSecretFromEnv("X", { X: "order-service-secret" }), /X \(known_public_value\)/);
  });
});
