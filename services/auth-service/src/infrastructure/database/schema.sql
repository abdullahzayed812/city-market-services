CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(36) PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('CUSTOMER', 'VENDOR', 'COURIER', 'DELIVERY_MANAGER', 'ADMIN') NOT NULL,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_email (email),
  INDEX idx_role (role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(36) PRIMARY KEY,
  user_id VARCHAR(36) NOT NULL,
  device_id VARCHAR(255) NOT NULL,
  platform VARCHAR(20) NULL,
  browser VARCHAR(100) NULL,
  os VARCHAR(100) NULL,
  device_name VARCHAR(255) NULL,
  ip_address VARCHAR(45) NULL,
  refresh_token_hash CHAR(64) NOT NULL,
  previous_token_hash CHAR(64) NULL,
  last_activity TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  revoked_reason VARCHAR(50) NULL,
  revoked_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE INDEX idx_sessions_refresh_token_hash (refresh_token_hash),
  INDEX idx_sessions_user_id (user_id),
  INDEX idx_sessions_previous_token_hash (previous_token_hash),
  INDEX idx_sessions_user_revoked (user_id, revoked),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- MEM P1-02: granular ADMIN permissions (decision D-4). One row per (admin, permission),
-- ever: a revocation keeps the row and sets revoked_*, and a later re-grant reuses it
-- (granted_* overwritten, revoked_* cleared). Active = revoked_at IS NULL. The full history
-- is in admin_permission_audit. The values must match the shared AdminPermission enum.
-- Only the application decides who may hold a permission (ADMIN role only); new ADMIN
-- accounts get no rows.
CREATE TABLE IF NOT EXISTS admin_permissions (
  user_id VARCHAR(36) NOT NULL,
  permission ENUM('APP_CONTROL', 'APP_EMERGENCY', 'MARKETING_MANAGE', 'MARKETING_APPROVE', 'COUPONS_MANAGE', 'ADS_PAYMENTS', 'ADMIN_PERMISSIONS_MANAGE') NOT NULL,
  -- NULL = granted by the seed (system), not by an admin
  granted_by VARCHAR(36) NULL,
  granted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_by VARCHAR(36) NULL,
  revoked_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, permission),
  INDEX idx_admin_permissions_permission (permission, revoked_at),
  CONSTRAINT fk_admin_permissions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_admin_permissions_revoked CHECK ((revoked_at IS NULL AND revoked_by IS NULL) OR revoked_at IS NOT NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Append-only record of every grant and revoke, written in the same transaction as the
-- change. No foreign keys: the trail outlives the accounts it mentions.
CREATE TABLE IF NOT EXISTS admin_permission_audit (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  -- ADMIN = actor_user_id made the change; SYSTEM = the seed (actor_user_id NULL)
  actor_type ENUM('ADMIN', 'SYSTEM') NOT NULL,
  actor_user_id VARCHAR(36) NULL,
  target_user_id VARCHAR(36) NOT NULL,
  permission ENUM('APP_CONTROL', 'APP_EMERGENCY', 'MARKETING_MANAGE', 'MARKETING_APPROVE', 'COUPONS_MANAGE', 'ADS_PAYMENTS', 'ADMIN_PERMISSIONS_MANAGE') NOT NULL,
  action ENUM('GRANT', 'REVOKE') NOT NULL,
  reason VARCHAR(500) NOT NULL,
  -- REVOKE: how many of the target's sessions were revoked with it
  sessions_revoked INT UNSIGNED NOT NULL DEFAULT 0,
  ip VARCHAR(45) NULL,
  user_agent VARCHAR(512) NULL,
  correlation_id VARCHAR(64) NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_perm_audit_target (target_user_id, created_at),
  INDEX idx_perm_audit_actor (actor_user_id, created_at),
  CONSTRAINT chk_perm_audit_actor CHECK ((actor_type = 'SYSTEM' AND actor_user_id IS NULL) OR (actor_type = 'ADMIN' AND actor_user_id IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
