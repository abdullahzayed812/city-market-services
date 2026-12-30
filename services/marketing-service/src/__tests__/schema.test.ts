import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import {
  AppExperienceEmergencyMode,
  AppExperienceKey,
  AppExperienceRuleMode,
  AppExperienceRuleStatus,
  AdDestinationType,
  AdSource,
  AdStatus,
  CampaignOfferKind,
  CampaignStatus,
  OfferDiscountType,
  OfferPauseReason,
  OfferStatus,
} from "@city-market/shared";
import { readSchemaStatements, SCHEMA_PATH, SEEDED_APP_KEYS, assertSafeDbName } from "../infrastructure/database/schema-tools";

const statements = readSchemaStatements();
const table = (name: string) => statements.find((s) => s.includes(`CREATE TABLE IF NOT EXISTS ${name} `))!;
const enumValues = (stmt: string, column: string) => {
  const m = new RegExp(`\\b${column} ENUM\\(([^)]*)\\)`).exec(stmt);
  assert.ok(m, `${column} ENUM not found`);
  return m![1].split(",").map((v) => v.trim().replace(/'/g, "")).sort();
};
const sorted = (o: object) => Object.values(o).sort();

describe("schema.sql", () => {
  test("exactly the Phase 01 tables plus the Phase 2 marketing platform tables, nothing else", () => {
    const phase01 = ["app_experience_configs", "app_experience_rules", "admin_audit_log", "app_experience_effective_state", "app_experience_event_outbox"];
    const phase2 = ["ad_placements", "campaigns", "ads", "offers", "offer_items", "offer_history", "home_layouts", "home_layout_versions", "marketing_daily_stats"];
    assert.equal(statements.length, phase01.length + phase2.length);
    for (const t of [...phase01, ...phase2]) assert.ok(table(t), t);
    // Coupons stay out of V1 (D-P2)
    const raw = fs.readFileSync(SCHEMA_PATH, "utf8");
    assert.doesNotMatch(raw, /\bcoupon\w*\b/i);
  });

  test("marketing enums match the shared contracts (no drift)", () => {
    assert.deepEqual(enumValues(table("campaigns"), "status"), sorted(CampaignStatus));
    assert.deepEqual(enumValues(table("campaigns"), "offer_kind"), sorted(CampaignOfferKind));
    assert.deepEqual(enumValues(table("offers"), "status"), sorted(OfferStatus));
    assert.deepEqual(enumValues(table("offers"), "pause_reason"), sorted(OfferPauseReason));
    assert.deepEqual(enumValues(table("offer_items"), "discount_type"), sorted(OfferDiscountType));
    assert.deepEqual(enumValues(table("ads"), "status"), sorted(AdStatus));
    assert.deepEqual(enumValues(table("ads"), "source"), sorted(AdSource));
    assert.deepEqual(enumValues(table("ads"), "destination_type"), sorted(AdDestinationType));
  });

  test("financial guards are enforced by the database too", () => {
    assert.match(table("offer_items"), /sale_price > 0 AND sale_price < reference_price AND discount_pct > 0 AND discount_pct <= 50/);
    assert.match(table("campaigns"), /max_discount_pct <= 50/);
    assert.match(table("offers"), /\(status = 'PAUSED'\) = \(pause_reason IS NOT NULL\)/);
  });

  test("safe to re-run: only CREATE TABLE IF NOT EXISTS, no destructive or data statements", () => {
    for (const s of statements) {
      assert.match(s, /^CREATE TABLE IF NOT EXISTS /);
      // ("ON DELETE / ON UPDATE" in foreign keys and timestamps are fine)
      assert.doesNotMatch(s, /\b(DROP|TRUNCATE|ALTER|INSERT|REPLACE\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET|CREATE\s+INDEX|RENAME)\b/i);
    }
  });

  test("enums match the shared contracts (no drift)", () => {
    const keys = sorted(AppExperienceKey);
    assert.deepEqual(enumValues(table("app_experience_configs"), "app_key"), keys);
    assert.deepEqual(enumValues(table("app_experience_rules"), "app_key"), keys);
    assert.deepEqual(enumValues(table("app_experience_effective_state"), "app_key"), keys);
    assert.deepEqual(enumValues(table("app_experience_event_outbox"), "app_key"), keys);
    assert.deepEqual(enumValues(table("app_experience_configs"), "emergency_mode"), sorted(AppExperienceEmergencyMode));
    assert.deepEqual(enumValues(table("app_experience_rules"), "mode"), sorted(AppExperienceRuleMode));
    assert.deepEqual(enumValues(table("app_experience_rules"), "status"), sorted(AppExperienceRuleStatus));
  });

  test("FORCE_UPDATE is not a rule mode (derived from minimum versions only)", () => {
    assert.ok(!enumValues(table("app_experience_rules"), "mode").includes("FORCE_UPDATE"));
  });

  test("approved columns are present", () => {
    const cfg = table("app_experience_configs");
    for (const c of ["min_version_android", "min_version_ios", "latest_version_android", "latest_version_ios", "store_url_android", "store_url_ios", "emergency_mode", "emergency_reason", "emergency_block_new_work BOOLEAN NOT NULL DEFAULT TRUE", "emergency_set_by", "emergency_set_at", "config_version", "updated_by", "created_at", "updated_at"]) assert.ok(cfg.includes(c), c);
    const rules = table("app_experience_rules");
    for (const c of ["title_ar", "title_en", "body_ar", "body_en", "image_url", "countdown_to", "cta_label_ar", "cta_label_en", "cta_url", "starts_at TIMESTAMP NOT NULL", "ends_at TIMESTAMP NULL", "priority INT NOT NULL DEFAULT 0", "allow_active_work BOOLEAN NOT NULL DEFAULT TRUE", "block_new_work BOOLEAN NOT NULL DEFAULT TRUE", "dismissible", "status ENUM", "created_by", "updated_by"]) assert.ok(rules.includes(c), c);
    const audit = table("admin_audit_log");
    for (const c of ["actor_user_id", "actor_role", "entity_type", "entity_id", "action", "before_data JSON", "after_data JSON", "reason", "ip", "user_agent", "correlation_id", "created_at TIMESTAMP(3)"]) assert.ok(audit.includes(c), c);
  });

  test("indexes and constraints are declared inline", () => {
    assert.match(table("app_experience_rules"), /INDEX idx_app_rules_lookup \(app_key, status, starts_at, ends_at\)/);
    assert.match(table("app_experience_rules"), /FOREIGN KEY \(app_key\) REFERENCES app_experience_configs \(app_key\)/);
    assert.match(table("app_experience_rules"), /CHECK \(ends_at IS NULL OR ends_at > starts_at\)/);
    assert.match(table("app_experience_configs"), /CHECK \(emergency_mode = 'NONE' OR emergency_reason IS NOT NULL\)/);
    assert.match(table("admin_audit_log"), /INDEX idx_audit_entity \(entity_type, entity_id, created_at\)/);
    assert.match(table("admin_audit_log"), /INDEX idx_audit_actor \(actor_user_id, created_at\)/);
  });

  test("P1-07 outbox: unique event id, due-row and cleanup indexes, epoch-ms instants", () => {
    const outbox = table("app_experience_event_outbox");
    assert.match(outbox, /UNIQUE KEY uq_outbox_event \(event_id\)/);
    assert.match(outbox, /INDEX idx_outbox_due \(status, available_at_ms, seq\)/);
    assert.match(outbox, /INDEX idx_outbox_cleanup \(status, created_at_ms\)/);
    assert.deepEqual(enumValues(outbox, "status"), ["FAILED", "PENDING", "PUBLISHED"]);
    for (const c of ["available_at_ms BIGINT NOT NULL", "created_at_ms BIGINT NOT NULL", "published_at_ms BIGINT NULL", "payload JSON NOT NULL"]) assert.ok(outbox.includes(c), c);
    const state = table("app_experience_effective_state");
    assert.match(state, /FOREIGN KEY \(app_key\) REFERENCES app_experience_configs \(app_key\)/);
    assert.deepEqual(enumValues(state, "changed_by"), ["ADMIN", "SCHEDULER"]);
  });

  test("seed list is the five gated apps (no admin)", () => {
    assert.deepEqual([...SEEDED_APP_KEYS].sort(), sorted(AppExperienceKey));
    assert.equal(SEEDED_APP_KEYS.length, 5);
  });

  test("database names are validated before being interpolated", () => {
    assert.equal(assertSafeDbName("marketing_db"), "marketing_db");
    for (const bad of ["", "a`b", "x; DROP DATABASE auth_db", "a b", "a".repeat(65)]) assert.throws(() => assertSafeDbName(bad));
  });
});
