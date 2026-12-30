-- marketing_db (marketing-service). MEM Phase 01: App Experience Control + MEM audit log.
-- Applied on every `docker compose up` by docker/mysql/init-schemas.sh and by `npm run db:init`.
-- Every statement must stay safe to run again on an existing database: CREATE TABLE IF NOT
-- EXISTS only, indexes and constraints declared inline (no separate CREATE INDEX / ALTER),
-- and no data statements (seed rows live in seed-db.ts).
-- Instants are TIMESTAMP (stored as UTC by MySQL), the convention of the other services.

-- One row per gated app: the baseline (minimum / latest version and store link per
-- platform) and the emergency override. Admin apps have no row: they are never gated.
CREATE TABLE IF NOT EXISTS app_experience_configs (
  app_key ENUM('CUSTOMER', 'MERCHANT', 'DELIVERY_OFFICE', 'COURIER', 'FREE_COURIER') NOT NULL PRIMARY KEY,
  -- NULL = no minimum (never force an update on that platform)
  min_version_android VARCHAR(32) NULL,
  min_version_ios VARCHAR(32) NULL,
  latest_version_android VARCHAR(32) NULL,
  latest_version_ios VARCHAR(32) NULL,
  store_url_android VARCHAR(512) NULL,
  store_url_ios VARCHAR(512) NULL,
  -- Emergency override: anything but NONE wins over every other mode
  emergency_mode ENUM('NONE', 'MAINTENANCE', 'COMING_SOON') NOT NULL DEFAULT 'NONE',
  emergency_reason TEXT NULL,
  -- D-18: new orders / freelance claims are refused while the emergency is on
  emergency_block_new_work BOOLEAN NOT NULL DEFAULT TRUE,
  emergency_set_by VARCHAR(36) NULL,
  emergency_set_at TIMESTAMP NULL DEFAULT NULL,
  -- Bumped on every change (audit/debug, the public ETag hashes the resolved payload)
  config_version INT UNSIGNED NOT NULL DEFAULT 1,
  updated_by VARCHAR(36) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  -- An emergency always carries a reason
  CONSTRAINT chk_app_cfg_emergency_reason CHECK (emergency_mode = 'NONE' OR emergency_reason IS NOT NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Scheduled modes per app. Active while starts_at <= now < ends_at (ends_at NULL = open-ended)
-- and status = SCHEDULED. FORCE_UPDATE is not a rule mode: it comes from the minimum version.
CREATE TABLE IF NOT EXISTS app_experience_rules (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  app_key ENUM('CUSTOMER', 'MERCHANT', 'DELIVERY_OFFICE', 'COURIER', 'FREE_COURIER') NOT NULL,
  mode ENUM('COMING_SOON', 'MAINTENANCE', 'ANNOUNCEMENT') NOT NULL,
  title_ar VARCHAR(200) NULL,
  title_en VARCHAR(200) NULL,
  body_ar TEXT NULL,
  body_en TEXT NULL,
  image_url VARCHAR(1024) NULL,
  -- COMING_SOON countdown target (optional)
  countdown_to TIMESTAMP NULL DEFAULT NULL,
  cta_label_ar VARCHAR(100) NULL,
  cta_label_en VARCHAR(100) NULL,
  cta_url VARCHAR(1024) NULL,
  starts_at TIMESTAMP NOT NULL,
  ends_at TIMESTAMP NULL DEFAULT NULL,
  -- Ties among active rules of the same mode: higher priority, later starts_at, smaller id
  priority INT NOT NULL DEFAULT 0,
  -- Essential screens for work in progress stay usable (maintenance allowlists)
  allow_active_work BOOLEAN NOT NULL DEFAULT TRUE,
  -- D-18: refuse new orders / freelance claims while this rule is the effective mode
  block_new_work BOOLEAN NOT NULL DEFAULT TRUE,
  -- Announcements only: the user may close it (remembered per rule id)
  dismissible BOOLEAN NOT NULL DEFAULT TRUE,
  status ENUM('DRAFT', 'SCHEDULED', 'CANCELLED') NOT NULL DEFAULT 'DRAFT',
  created_by VARCHAR(36) NOT NULL,
  updated_by VARCHAR(36) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_app_rules_lookup (app_key, status, starts_at, ends_at),
  CONSTRAINT fk_app_rules_config FOREIGN KEY (app_key) REFERENCES app_experience_configs (app_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT chk_app_rules_window CHECK (ends_at IS NULL OR ends_at > starts_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- MEM-wide admin audit trail. Append-only: the application only ever INSERTs, in the same
-- transaction as the change it records. before_data / after_data hold JSON snapshots
-- (named so to avoid the reserved word BEFORE).
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  actor_user_id VARCHAR(36) NOT NULL,
  actor_role VARCHAR(32) NOT NULL,
  entity_type VARCHAR(64) NOT NULL,
  entity_id VARCHAR(64) NOT NULL,
  action VARCHAR(64) NOT NULL,
  before_data JSON NULL,
  after_data JSON NULL,
  reason TEXT NULL,
  ip VARCHAR(45) NULL,
  user_agent VARCHAR(512) NULL,
  correlation_id VARCHAR(64) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_audit_entity (entity_type, entity_id, created_at),
  INDEX idx_audit_actor (actor_user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- MEM P1-07. What was last ANNOUNCED for each app: a fingerprint of the effective state
-- (effective mode/rule/content + active announcement, as the shared resolver computes it
-- for a client without platform/version gating). The scheduler compares the current
-- resolution with this row to detect a rule start/end, including one that passed while the
-- service was down. Written in the same transaction as the outbox rows it causes, under the
-- app's config row lock. Operational state, not history: one row per app, overwritten.
-- Instants are epoch milliseconds (BIGINT): no session time zone can shift them.
CREATE TABLE IF NOT EXISTS app_experience_effective_state (
  app_key ENUM('CUSTOMER', 'MERCHANT', 'DELIVERY_OFFICE', 'COURIER', 'FREE_COURIER') NOT NULL PRIMARY KEY,
  fingerprint VARCHAR(80) NOT NULL,
  config_version INT UNSIGNED NOT NULL,
  effective_mode VARCHAR(32) NOT NULL,
  effective_rule_id VARCHAR(36) NULL,
  announcement_rule_id VARCHAR(36) NULL,
  next_transition_at_ms BIGINT NULL,
  evaluated_at_ms BIGINT NOT NULL,
  changed_at_ms BIGINT NOT NULL,
  -- ADMIN: recorded by an admin write; SCHEDULER: a rule boundary found by the reconciler
  changed_by ENUM('ADMIN', 'SCHEDULER') NOT NULL,
  -- MEM P1-08.2: versionless effective blockNewWork at evaluated_at_ms. NULL = block tracking
  -- not initialized for this row (a row from before these columns): treated as no history.
  block_new_work BOOLEAN NULL DEFAULT NULL,
  -- Start of the current continuous new-work block (epoch ms), kept across source changes
  -- (maintenance → emergency, rule → rule). NULL when not blocked, and also while blocked
  -- since an unknown instant (decision D-K: never guessed; freelance claims are refused).
  block_started_at_ms BIGINT NULL DEFAULT NULL,
  CONSTRAINT chk_app_state_block_start CHECK (block_started_at_ms IS NULL OR block_new_work = TRUE),
  CONSTRAINT fk_app_state_config FOREIGN KEY (app_key) REFERENCES app_experience_configs (app_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- MEM P1-07 transactional outbox. App Experience events (APP_CONFIG_CHANGED,
-- ADMIN_DATA_CHANGED) are inserted in the same transaction as the change that causes them
-- and published to RabbitMQ afterwards; a row is marked PUBLISHED only after the broker
-- confirmed the message. event_id is the event's id on the wire (consumers drop duplicates
-- by it). PUBLISHED and FAILED rows are deleted after the retention period (7 days).
CREATE TABLE IF NOT EXISTS app_experience_event_outbox (
  seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id VARCHAR(36) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  -- NULL for marketing events (campaigns, offers, ads), which belong to no gated app
  app_key ENUM('CUSTOMER', 'MERCHANT', 'DELIVERY_OFFICE', 'COURIER', 'FREE_COURIER') NULL,
  payload JSON NOT NULL,
  status ENUM('PENDING', 'PUBLISHED', 'FAILED') NOT NULL DEFAULT 'PENDING',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  -- Not published by the relay before this instant (lets the writer publish it first)
  available_at_ms BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  published_at_ms BIGINT NULL,
  last_error VARCHAR(255) NULL,
  UNIQUE KEY uq_outbox_event (event_id),
  INDEX idx_outbox_due (status, available_at_ms, seq),
  INDEX idx_outbox_cleanup (status, created_at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ─────────────────────────────────────────────────────────────────────────────────────────
-- MEM marketing platform (Phase 2). Instants are TIMESTAMP (UTC), read with UNIX_TIMESTAMP()
-- inside a session pinned to UTC, like the App Experience tables. Images are R2 object KEYS
-- (media-service); URLs are resolved on read. Display states (scheduled / live / active /
-- expired) are derived from time, never stored. Every admin write bumps `revision` and is
-- recorded in admin_audit_log in the same transaction.

-- Admin-tunable settings of the code-defined placements (shared AD_PLACEMENTS). One row per
-- known key, created at startup; there is no API to add keys.
CREATE TABLE IF NOT EXISTS ad_placements (
  placement_key VARCHAR(64) NOT NULL PRIMARY KEY,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  max_items INT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  updated_by VARCHAR(36) NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT chk_placement_max_items CHECK (max_items BETWEEN 1 AND 20)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Vendor-targeted campaigns: an invitation to submit offers. A campaign never changes a price
-- by itself, and is never a customer-facing ad by itself (ads may link to it).
CREATE TABLE IF NOT EXISTS campaigns (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  title_ar VARCHAR(160) NOT NULL,
  title_en VARCHAR(160) NOT NULL,
  description_ar TEXT NULL,
  description_en TEXT NULL,
  objectives_ar TEXT NULL,
  objectives_en TEXT NULL,
  instructions_ar TEXT NULL,
  instructions_en TEXT NULL,
  terms_ar TEXT NULL,
  terms_en TEXT NULL,
  benefits_ar TEXT NULL,
  benefits_en TEXT NULL,
  banner_image_key VARCHAR(255) NULL,
  offer_kind ENUM('STANDARD', 'FLASH') NOT NULL DEFAULT 'STANDARD',
  starts_at TIMESTAMP NOT NULL,
  ends_at TIMESTAMP NOT NULL,
  -- Last moment a merchant may submit (or resubmit) an offer
  participation_deadline TIMESTAMP NOT NULL,
  min_discount_pct DECIMAL(5, 2) NOT NULL DEFAULT 1.00,
  max_discount_pct DECIMAL(5, 2) NOT NULL,
  -- NULL = no limit; counts the products of the merchant's live offers in this campaign
  max_products_per_vendor INT UNSIGNED NULL,
  -- Eligibility (JSON arrays; empty = everyone): vendor types, vendor ids, global category ids
  eligible_vendor_types JSON NOT NULL,
  eligible_vendor_ids JSON NOT NULL,
  eligible_category_ids JSON NOT NULL,
  -- Approved offers appear in customer offer sections / the campaign page
  customer_visible BOOLEAN NOT NULL DEFAULT TRUE,
  -- Promotional benefit: participating offers are eligible for featured homepage sections
  featured BOOLEAN NOT NULL DEFAULT FALSE,
  status ENUM('DRAFT', 'PUBLISHED', 'PAUSED', 'ARCHIVED') NOT NULL DEFAULT 'DRAFT',
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  published_at TIMESTAMP NULL DEFAULT NULL,
  created_by VARCHAR(36) NOT NULL,
  updated_by VARCHAR(36) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_campaign_status (status, starts_at, ends_at),
  CONSTRAINT chk_campaign_window CHECK (ends_at > starts_at),
  CONSTRAINT chk_campaign_deadline CHECK (participation_deadline <= ends_at),
  CONSTRAINT chk_campaign_discount CHECK (max_discount_pct > 0 AND max_discount_pct <= 50 AND min_discount_pct >= 0 AND min_discount_pct <= max_discount_pct)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Ads. The placement decides the app (Customer or Vendor). Merchant ads may only use Customer
-- placements (checked on write against the shared registry).
CREATE TABLE IF NOT EXISTS ads (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  source ENUM('PLATFORM', 'MERCHANT') NOT NULL DEFAULT 'PLATFORM',
  vendor_id VARCHAR(36) NULL,
  campaign_id VARCHAR(36) NULL,
  placement_key VARCHAR(64) NOT NULL,
  title_ar VARCHAR(120) NULL,
  title_en VARCHAR(120) NULL,
  subtitle_ar VARCHAR(200) NULL,
  subtitle_en VARCHAR(200) NULL,
  image_key VARCHAR(255) NOT NULL,
  image_width INT UNSIGNED NULL,
  image_height INT UNSIGNED NULL,
  destination_type ENUM('NONE', 'CAMPAIGN', 'VENDOR', 'PRODUCT', 'CATEGORY', 'URL') NOT NULL DEFAULT 'NONE',
  destination_ref VARCHAR(512) NULL,
  starts_at TIMESTAMP NOT NULL,
  ends_at TIMESTAMP NULL DEFAULT NULL,
  -- Higher first; ties: later start, then id
  priority INT NOT NULL DEFAULT 0,
  status ENUM('DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED') NOT NULL DEFAULT 'DRAFT',
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  created_by VARCHAR(36) NOT NULL,
  updated_by VARCHAR(36) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ads_serving (placement_key, status, starts_at, ends_at, priority),
  INDEX idx_ads_campaign (campaign_id),
  CONSTRAINT fk_ads_placement FOREIGN KEY (placement_key) REFERENCES ad_placements (placement_key) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT chk_ads_window CHECK (ends_at IS NULL OR ends_at > starts_at),
  CONSTRAINT chk_ads_merchant CHECK (source = 'PLATFORM' OR vendor_id IS NOT NULL),
  CONSTRAINT chk_ads_destination CHECK (destination_type = 'NONE' OR destination_ref IS NOT NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- A merchant's offer in a campaign: one or more of its own products at a promotional price.
-- Stored states only; SCHEDULED / ACTIVE / EXPIRED come from the window (shared offerDisplayStatus).
CREATE TABLE IF NOT EXISTS offers (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  campaign_id VARCHAR(36) NOT NULL,
  vendor_id VARCHAR(36) NOT NULL,
  -- The merchant user who created it (notifications go to the store's user)
  vendor_user_id VARCHAR(36) NOT NULL,
  status ENUM('DRAFT', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'PAUSED', 'WITHDRAWN') NOT NULL DEFAULT 'DRAFT',
  -- Bumped by every material change; admin decisions name the revision they reviewed
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  starts_at TIMESTAMP NOT NULL,
  ends_at TIMESTAMP NOT NULL,
  title_ar VARCHAR(160) NULL,
  title_en VARCHAR(160) NULL,
  description_ar TEXT NULL,
  description_en TEXT NULL,
  -- Private (offer-images/...) while not approved; the approved copy is public (marketing/...)
  image_key VARCHAR(255) NULL,
  public_image_key VARCHAR(255) NULL,
  pause_reason ENUM('VENDOR', 'ADMIN', 'PRICE_CHANGED') NULL,
  review_note TEXT NULL,
  reviewed_by VARCHAR(36) NULL,
  reviewed_at TIMESTAMP NULL DEFAULT NULL,
  submitted_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_offers_vendor (vendor_id, status),
  INDEX idx_offers_campaign (campaign_id, status),
  INDEX idx_offers_status (status, starts_at, ends_at),
  CONSTRAINT fk_offers_campaign FOREIGN KEY (campaign_id) REFERENCES campaigns (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT chk_offers_window CHECK (ends_at > starts_at),
  CONSTRAINT chk_offers_paused CHECK ((status = 'PAUSED') = (pause_reason IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One product line of an offer. reference_price = the product's price when the offer was last
-- submitted (re-checked at approval); an offer only applies while the current price equals it.
CREATE TABLE IF NOT EXISTS offer_items (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  offer_id VARCHAR(36) NOT NULL,
  vendor_product_id VARCHAR(36) NOT NULL,
  product_name VARCHAR(255) NOT NULL,
  global_category_id VARCHAR(36) NULL,
  measurement_type ENUM('UNIT', 'WEIGHT') NOT NULL,
  discount_type ENUM('PERCENTAGE', 'FIXED_PRICE') NOT NULL,
  discount_value DECIMAL(10, 2) NOT NULL,
  reference_price DECIMAL(10, 2) NOT NULL,
  sale_price DECIMAL(10, 2) NOT NULL,
  discount_pct DECIMAL(5, 2) NOT NULL,
  UNIQUE KEY uq_offer_item_product (offer_id, vendor_product_id),
  INDEX idx_offer_items_product (vendor_product_id),
  CONSTRAINT fk_offer_items_offer FOREIGN KEY (offer_id) REFERENCES offers (id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT chk_offer_items_price CHECK (sale_price > 0 AND sale_price < reference_price AND discount_pct > 0 AND discount_pct <= 50)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Every state change and material edit of an offer (what the merchant and the admins see)
CREATE TABLE IF NOT EXISTS offer_history (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  offer_id VARCHAR(36) NOT NULL,
  action VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL,
  revision INT UNSIGNED NOT NULL,
  note TEXT NULL,
  actor_user_id VARCHAR(36) NULL,
  actor_role VARCHAR(32) NOT NULL,
  snapshot JSON NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_offer_history (offer_id, created_at),
  CONSTRAINT fk_offer_history_offer FOREIGN KEY (offer_id) REFERENCES offers (id) ON UPDATE RESTRICT ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Homepage layout per app (CUSTOMER today): the admin edits the draft; publishing copies it
-- into an immutable numbered version, which both customer clients render.
CREATE TABLE IF NOT EXISTS home_layouts (
  app_key VARCHAR(32) NOT NULL PRIMARY KEY,
  draft_sections JSON NOT NULL,
  draft_revision INT UNSIGNED NOT NULL DEFAULT 1,
  published_version INT UNSIGNED NULL,
  updated_by VARCHAR(36) NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS home_layout_versions (
  app_key VARCHAR(32) NOT NULL,
  version INT UNSIGNED NOT NULL,
  sections JSON NOT NULL,
  note VARCHAR(255) NULL,
  published_by VARCHAR(36) NOT NULL,
  published_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (app_key, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Impressions and clicks per day (UTC), counts only: no user, device or location is stored
CREATE TABLE IF NOT EXISTS marketing_daily_stats (
  stat_date DATE NOT NULL,
  entity_type ENUM('AD', 'OFFER', 'CAMPAIGN') NOT NULL,
  entity_id VARCHAR(36) NOT NULL,
  placement_key VARCHAR(64) NOT NULL DEFAULT '',
  impressions INT UNSIGNED NOT NULL DEFAULT 0,
  clicks INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (stat_date, entity_type, entity_id, placement_key),
  INDEX idx_stats_entity (entity_type, entity_id, stat_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
