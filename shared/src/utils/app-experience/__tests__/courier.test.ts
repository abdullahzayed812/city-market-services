import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AppExperienceKey } from "../../../enums/app-experience.enum.js";
import { resolveCourierAppKey } from "../courier.js";

describe("resolveCourierAppKey", () => {
  test("before login (no profile) → COURIER", () => {
    assert.equal(resolveCourierAppKey(), AppExperienceKey.COURIER);
    assert.equal(resolveCourierAppKey(undefined), AppExperienceKey.COURIER);
  });

  test("profile still loading (null / empty) → COURIER", () => {
    assert.equal(resolveCourierAppKey(null), AppExperienceKey.COURIER);
    assert.equal(resolveCourierAppKey({}), AppExperienceKey.COURIER);
    assert.equal(resolveCourierAppKey({ courierType: null }), AppExperienceKey.COURIER);
  });

  test("FREELANCE → FREE_COURIER", () => {
    assert.equal(resolveCourierAppKey({ courierType: "FREELANCE" }), AppExperienceKey.FREE_COURIER);
  });

  test("OFFICE and any other type → COURIER", () => {
    assert.equal(resolveCourierAppKey({ courierType: "OFFICE" }), AppExperienceKey.COURIER);
    assert.equal(resolveCourierAppKey({ courierType: "SOMETHING_NEW" }), AppExperienceKey.COURIER);
    // The DB value is the exact upper-case enum; anything else is not FREELANCE
    assert.equal(resolveCourierAppKey({ courierType: "freelance" }), AppExperienceKey.COURIER);
  });

  test("works with a full courier profile object", () => {
    const profile = { id: "c1", userId: "u1", courierType: "FREELANCE" as const, approvalStatus: "APPROVED" };
    assert.equal(resolveCourierAppKey(profile), AppExperienceKey.FREE_COURIER);
  });
});
