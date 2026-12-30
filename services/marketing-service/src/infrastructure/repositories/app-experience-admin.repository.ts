import { PoolConnection, RowDataPacket } from "mysql2/promise";
import { AppError, AppExperienceEmergencyMode, AppExperienceKey, AppExperienceRuleMode, AppExperienceRuleStatus } from "@city-market/shared";
import { IDatabase } from "@city-market/shared/node";
import {
  AdminAppConfig,
  AdminRule,
  AppBaseline,
  AuditAction,
  AuditEntityType,
  AuditEntry,
  EmergencyState,
  RuleFields,
} from "../../core/entities/app-experience-admin.entity";
import { AppExperienceAdminTx, IAppExperienceAdminRepository, RuleListFilter } from "../../core/interfaces/app-experience-admin.repository";
import { AppExperienceRule } from "../../core/entities/app-experience-rule.entity";
import { EffectiveStateRecord, OutboxEvent, StateChangedBy } from "../../core/entities/app-experience-events.entity";
import { LIVE_RULES_SQL, liveRulesParams, toLiveRule } from "./app-experience-rule.repository";

// Instants: read with UNIX_TIMESTAMP() and written with FROM_UNIXTIME(), inside a session
// pinned to UTC for the transaction (see transaction()), so neither the MySQL session zone
// nor the Node process zone can shift a value, DST changes included.

const epochMs = (v: unknown): number | null => (v === null || v === undefined ? null : Math.round(Number(v) * 1000));
const seconds = (ms: number | null): number | null => (ms === null ? null : Math.floor(ms / 1000));

export const CONFIG_COLUMNS = `app_key, min_version_android, min_version_ios, latest_version_android, latest_version_ios,
  store_url_android, store_url_ios, emergency_mode, emergency_reason, emergency_block_new_work, emergency_set_by,
  UNIX_TIMESTAMP(emergency_set_at) AS emergency_set_at_s, config_version, updated_by, UNIX_TIMESTAMP(updated_at) AS updated_at_s`;

export const toConfig = (r: RowDataPacket): AdminAppConfig => ({
  appKey: r.app_key as AppExperienceKey,
  minVersionAndroid: r.min_version_android ?? null,
  minVersionIos: r.min_version_ios ?? null,
  latestVersionAndroid: r.latest_version_android ?? null,
  latestVersionIos: r.latest_version_ios ?? null,
  storeUrlAndroid: r.store_url_android ?? null,
  storeUrlIos: r.store_url_ios ?? null,
  emergencyMode: r.emergency_mode as AppExperienceEmergencyMode,
  emergencyReason: r.emergency_reason ?? null,
  emergencyBlockNewWork: Boolean(r.emergency_block_new_work),
  emergencySetBy: r.emergency_set_by ?? null,
  emergencySetAt: epochMs(r.emergency_set_at_s),
  configVersion: Number(r.config_version),
  updatedBy: r.updated_by ?? null,
  updatedAt: epochMs(r.updated_at_s),
});

const RULE_COLUMNS = `id, app_key, mode, status, title_ar, title_en, body_ar, body_en, image_url,
  UNIX_TIMESTAMP(countdown_to) AS countdown_to_s, cta_label_ar, cta_label_en, cta_url,
  UNIX_TIMESTAMP(starts_at) AS starts_at_s, UNIX_TIMESTAMP(ends_at) AS ends_at_s, priority, allow_active_work,
  block_new_work, dismissible, created_by, updated_by, UNIX_TIMESTAMP(created_at) AS created_at_s,
  UNIX_TIMESTAMP(updated_at) AS updated_at_s`;

const toRule = (r: RowDataPacket): AdminRule => ({
  id: r.id,
  appKey: r.app_key as AppExperienceKey,
  mode: r.mode as AppExperienceRuleMode,
  status: r.status as AppExperienceRuleStatus,
  titleAr: r.title_ar ?? "",
  titleEn: r.title_en ?? "",
  bodyAr: r.body_ar ?? "",
  bodyEn: r.body_en ?? "",
  imageUrl: r.image_url ?? null,
  countdownTo: epochMs(r.countdown_to_s),
  ctaLabelAr: r.cta_label_ar ?? null,
  ctaLabelEn: r.cta_label_en ?? null,
  ctaUrl: r.cta_url ?? null,
  startsAt: epochMs(r.starts_at_s)!,
  endsAt: epochMs(r.ends_at_s),
  priority: Number(r.priority),
  allowActiveWork: Boolean(r.allow_active_work),
  blockNewWork: Boolean(r.block_new_work),
  dismissible: Boolean(r.dismissible),
  createdBy: r.created_by,
  updatedBy: r.updated_by ?? null,
  createdAt: epochMs(r.created_at_s),
  updatedAt: epochMs(r.updated_at_s),
});

const json = (v: unknown): Record<string, unknown> | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v as Record<string, unknown>;
};

export const toAudit = (r: RowDataPacket): AuditEntry => ({
  id: r.id,
  actorUserId: r.actor_user_id,
  actorRole: r.actor_role,
  entityType: r.entity_type as AuditEntityType,
  entityId: r.entity_id,
  action: r.action as AuditAction,
  before: json(r.before_data),
  after: json(r.after_data),
  reason: r.reason ?? null,
  ip: r.ip ?? null,
  userAgent: r.user_agent ?? null,
  correlationId: r.correlation_id ?? null,
  createdAt: epochMs(r.created_at_s) ?? undefined,
});

// Entity field → column. Instants are converted with FROM_UNIXTIME(seconds).
const CONFIG_COLUMN: Record<keyof (AppBaseline & EmergencyState), { col: string; instant?: boolean }> = {
  minVersionAndroid: { col: "min_version_android" },
  minVersionIos: { col: "min_version_ios" },
  latestVersionAndroid: { col: "latest_version_android" },
  latestVersionIos: { col: "latest_version_ios" },
  storeUrlAndroid: { col: "store_url_android" },
  storeUrlIos: { col: "store_url_ios" },
  emergencyMode: { col: "emergency_mode" },
  emergencyReason: { col: "emergency_reason" },
  emergencyBlockNewWork: { col: "emergency_block_new_work" },
  emergencySetBy: { col: "emergency_set_by" },
  emergencySetAt: { col: "emergency_set_at", instant: true },
};

const RULE_COLUMN: Record<keyof RuleFields | "status", { col: string; instant?: boolean }> = {
  mode: { col: "mode" },
  status: { col: "status" },
  titleAr: { col: "title_ar" },
  titleEn: { col: "title_en" },
  bodyAr: { col: "body_ar" },
  bodyEn: { col: "body_en" },
  imageUrl: { col: "image_url" },
  countdownTo: { col: "countdown_to", instant: true },
  ctaLabelAr: { col: "cta_label_ar" },
  ctaLabelEn: { col: "cta_label_en" },
  ctaUrl: { col: "cta_url" },
  startsAt: { col: "starts_at", instant: true },
  endsAt: { col: "ends_at", instant: true },
  priority: { col: "priority" },
  allowActiveWork: { col: "allow_active_work" },
  blockNewWork: { col: "block_new_work" },
  dismissible: { col: "dismissible" },
};

const setClause = <K extends string>(change: Partial<Record<K, unknown>>, columns: Record<K, { col: string; instant?: boolean }>) => {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const key of Object.keys(change) as K[]) {
    const spec = columns[key];
    if (!spec) throw new Error(`unknown column for ${key}`);
    const value = change[key];
    if (spec.instant) {
      parts.push(value === null ? `${spec.col} = NULL` : `${spec.col} = FROM_UNIXTIME(?)`);
      if (value !== null) params.push(seconds(value as number));
    } else {
      parts.push(`${spec.col} = ?`);
      params.push(value);
    }
  }
  return { parts, params };
};

class MySqlAppExperienceAdminTx implements AppExperienceAdminTx {
  constructor(private readonly conn: PoolConnection) {}

  async lockConfig(appKey: AppExperienceKey): Promise<AdminAppConfig | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(`SELECT ${CONFIG_COLUMNS} FROM app_experience_configs WHERE app_key = ? FOR UPDATE`, [appKey]);
    return rows[0] ? toConfig(rows[0]) : null;
  }

  async lockRule(appKey: AppExperienceKey, ruleId: string): Promise<AdminRule | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(`SELECT ${RULE_COLUMNS} FROM app_experience_rules WHERE id = ? AND app_key = ? FOR UPDATE`, [
      ruleId,
      appKey,
    ]);
    return rows[0] ? toRule(rows[0]) : null;
  }

  async updateConfig(appKey: AppExperienceKey, change: Partial<AppBaseline & EmergencyState>, actorUserId: string): Promise<void> {
    const { parts, params } = setClause(change, CONFIG_COLUMN);
    parts.push("config_version = config_version + 1", "updated_by = ?");
    params.push(actorUserId, appKey);
    const [res]: any = await this.conn.query(`UPDATE app_experience_configs SET ${parts.join(", ")} WHERE app_key = ?`, params);
    if (res.affectedRows !== 1) throw new Error(`config ${appKey} was not updated`);
  }

  async insertRule(rule: RuleFields & { id: string; appKey: AppExperienceKey; status: AppExperienceRuleStatus; createdBy: string }): Promise<void> {
    await this.conn.query(
      `INSERT INTO app_experience_rules
         (id, app_key, mode, title_ar, title_en, body_ar, body_en, image_url, countdown_to, cta_label_ar, cta_label_en, cta_url,
          starts_at, ends_at, priority, allow_active_work, block_new_work, dismissible, status, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${rule.countdownTo === null ? "NULL" : "FROM_UNIXTIME(?)"}, ?, ?, ?,
          FROM_UNIXTIME(?), ${rule.endsAt === null ? "NULL" : "FROM_UNIXTIME(?)"}, ?, ?, ?, ?, ?, ?, ?)`,
      [
        rule.id,
        rule.appKey,
        rule.mode,
        rule.titleAr,
        rule.titleEn,
        rule.bodyAr,
        rule.bodyEn,
        rule.imageUrl,
        ...(rule.countdownTo === null ? [] : [seconds(rule.countdownTo)]),
        rule.ctaLabelAr,
        rule.ctaLabelEn,
        rule.ctaUrl,
        seconds(rule.startsAt),
        ...(rule.endsAt === null ? [] : [seconds(rule.endsAt)]),
        rule.priority,
        rule.allowActiveWork,
        rule.blockNewWork,
        rule.dismissible,
        rule.status,
        rule.createdBy,
        rule.createdBy,
      ],
    );
  }

  async updateRule(
    appKey: AppExperienceKey,
    ruleId: string,
    change: Partial<RuleFields> & { status?: AppExperienceRuleStatus },
    actorUserId: string,
  ): Promise<void> {
    const { parts, params } = setClause(change, RULE_COLUMN);
    parts.push("updated_by = ?");
    params.push(actorUserId, ruleId, appKey);
    const [res]: any = await this.conn.query(`UPDATE app_experience_rules SET ${parts.join(", ")} WHERE id = ? AND app_key = ?`, params);
    if (res.affectedRows !== 1) throw new Error(`rule ${ruleId} was not updated`);
  }

  async insertAudit(e: AuditEntry): Promise<void> {
    await this.conn.query(
      `INSERT INTO admin_audit_log
         (id, actor_user_id, actor_role, entity_type, entity_id, action, before_data, after_data, reason, ip, user_agent, correlation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        e.id,
        e.actorUserId,
        e.actorRole,
        e.entityType,
        e.entityId,
        e.action,
        e.before === null ? null : JSON.stringify(e.before),
        e.after === null ? null : JSON.stringify(e.after),
        e.reason,
        e.ip,
        e.userAgent,
        e.correlationId,
      ],
    );
  }

  async countLiveScheduled(appKey: AppExperienceKey, nowMs: number): Promise<number> {
    const [[row]] = await this.conn.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM app_experience_rules
        WHERE app_key = ? AND status = 'SCHEDULED' AND (ends_at IS NULL OR ends_at > FROM_UNIXTIME(?))`,
      [appKey, Math.floor(nowMs / 1000)],
    );
    return Number(row.n);
  }

  async tryLockConfig(appKey: AppExperienceKey): Promise<AdminAppConfig | "locked" | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(
      `SELECT ${CONFIG_COLUMNS} FROM app_experience_configs WHERE app_key = ? FOR UPDATE SKIP LOCKED`,
      [appKey],
    );
    if (rows[0]) return toConfig(rows[0]);
    // Empty: either the row is locked by someone else, or it doesn't exist
    const [exists] = await this.conn.query<RowDataPacket[]>(`SELECT 1 AS x FROM app_experience_configs WHERE app_key = ?`, [appKey]);
    return exists.length > 0 ? "locked" : null;
  }

  async readConfig(appKey: AppExperienceKey): Promise<AdminAppConfig | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(`SELECT ${CONFIG_COLUMNS} FROM app_experience_configs WHERE app_key = ?`, [appKey]);
    return rows[0] ? toConfig(rows[0]) : null;
  }

  async liveRules(appKey: AppExperienceKey, nowMs: number): Promise<AppExperienceRule[]> {
    const [rows] = await this.conn.query<RowDataPacket[]>(LIVE_RULES_SQL, liveRulesParams(appKey, nowMs));
    return rows.map(toLiveRule);
  }

  async getEffectiveState(appKey: AppExperienceKey): Promise<EffectiveStateRecord | null> {
    const [rows] = await this.conn.query<RowDataPacket[]>(
      `SELECT ${STATE_COLUMNS} FROM app_experience_effective_state WHERE app_key = ? FOR UPDATE`,
      [appKey],
    );
    return rows[0] ? toState(rows[0]) : null;
  }

  async saveEffectiveState(s: EffectiveStateRecord): Promise<void> {
    await this.conn.query(
      `INSERT INTO app_experience_effective_state (${STATE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE fingerprint = VALUES(fingerprint), config_version = VALUES(config_version),
         effective_mode = VALUES(effective_mode), effective_rule_id = VALUES(effective_rule_id),
         announcement_rule_id = VALUES(announcement_rule_id), next_transition_at_ms = VALUES(next_transition_at_ms),
         evaluated_at_ms = VALUES(evaluated_at_ms), changed_at_ms = VALUES(changed_at_ms), changed_by = VALUES(changed_by),
         block_new_work = VALUES(block_new_work), block_started_at_ms = VALUES(block_started_at_ms)`,
      [
        s.appKey,
        s.fingerprint,
        s.configVersion,
        s.effectiveMode,
        s.effectiveRuleId,
        s.announcementRuleId,
        s.nextTransitionAt,
        s.evaluatedAt,
        s.changedAt,
        s.changedBy,
        s.blockNewWork,
        s.blockNewWork ? s.blockStartedAt : null,
      ],
    );
  }

  async enqueueEvents(events: readonly OutboxEvent[]): Promise<void> {
    for (const e of events) {
      await this.conn.query(
        `INSERT INTO app_experience_event_outbox (event_id, event_type, app_key, payload, available_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [e.eventId, e.type, e.appKey, JSON.stringify(e.payload), e.availableAt, e.createdAt],
      );
    }
  }
}

export const STATE_COLUMNS = `app_key, fingerprint, config_version, effective_mode, effective_rule_id, announcement_rule_id,
  next_transition_at_ms, evaluated_at_ms, changed_at_ms, changed_by, block_new_work, block_started_at_ms`;

const msOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export const toState = (r: RowDataPacket): EffectiveStateRecord => ({
  appKey: r.app_key as AppExperienceKey,
  fingerprint: r.fingerprint,
  configVersion: Number(r.config_version),
  effectiveMode: r.effective_mode,
  effectiveRuleId: r.effective_rule_id ?? null,
  announcementRuleId: r.announcement_rule_id ?? null,
  nextTransitionAt: msOrNull(r.next_transition_at_ms),
  evaluatedAt: Number(r.evaluated_at_ms),
  changedAt: Number(r.changed_at_ms),
  changedBy: r.changed_by as StateChangedBy,
  blockNewWork: r.block_new_work === null || r.block_new_work === undefined ? null : Boolean(r.block_new_work),
  blockStartedAt: msOrNull(r.block_started_at_ms),
});

// Lock wait timeout, deadlock
const CONFLICT_ERRNOS = new Set([1205, 1213]);

export class AppExperienceAdminRepository implements IAppExperienceAdminRepository {
  constructor(private readonly db: Pick<IDatabase, "getPool">) {}

  async transaction<T>(fn: (tx: AppExperienceAdminTx) => Promise<T>): Promise<T> {
    const conn = await this.db.getPool().getConnection();
    let restoreZone: string | null = null;
    try {
      const [[zone]] = await conn.query<RowDataPacket[]>(`SELECT @@session.time_zone AS tz`);
      restoreZone = zone.tz;
      await conn.query(`SET time_zone = '+00:00'`);
      await conn.beginTransaction();
      try {
        const result = await fn(new MySqlAppExperienceAdminTx(conn));
        await conn.commit();
        return result;
      } catch (err: any) {
        await conn.rollback().catch(() => {});
        if (CONFLICT_ERRNOS.has(err?.errno)) throw new AppError(409, "concurrent_modification");
        throw err;
      }
    } finally {
      // The connection goes back to the pool: leave its session zone as it was
      if (restoreZone !== null) {
        try {
          await conn.query(`SET time_zone = ?`, [restoreZone]);
          conn.release();
        } catch {
          conn.destroy();
        }
      } else {
        conn.release();
      }
    }
  }

  async listConfigs(): Promise<AdminAppConfig[]> {
    const [rows] = await this.db.getPool().query<RowDataPacket[]>(`SELECT ${CONFIG_COLUMNS} FROM app_experience_configs ORDER BY app_key`);
    return rows.map(toConfig);
  }

  async findConfig(appKey: AppExperienceKey): Promise<AdminAppConfig | null> {
    const [rows] = await this.db.getPool().query<RowDataPacket[]>(`SELECT ${CONFIG_COLUMNS} FROM app_experience_configs WHERE app_key = ?`, [appKey]);
    return rows[0] ? toConfig(rows[0]) : null;
  }

  async listRules(appKey: AppExperienceKey, filter: RuleListFilter): Promise<{ rules: AdminRule[]; total: number }> {
    const where = filter.status ? `app_key = ? AND status = ?` : `app_key = ?`;
    const params: unknown[] = filter.status ? [appKey, filter.status] : [appKey];
    const pool = this.db.getPool();
    const [[count]] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM app_experience_rules WHERE ${where}`, params);
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT ${RULE_COLUMNS} FROM app_experience_rules WHERE ${where} ORDER BY starts_at DESC, id ASC LIMIT ? OFFSET ?`,
      [...params, filter.limit, filter.offset],
    );
    return { rules: rows.map(toRule), total: Number(count.n) };
  }

  async findRule(appKey: AppExperienceKey, ruleId: string): Promise<AdminRule | null> {
    const [rows] = await this.db.getPool().query<RowDataPacket[]>(`SELECT ${RULE_COLUMNS} FROM app_experience_rules WHERE id = ? AND app_key = ?`, [
      ruleId,
      appKey,
    ]);
    return rows[0] ? toRule(rows[0]) : null;
  }

  async listAudit(entityType: AuditEntityType, entityId: string, limit: number): Promise<AuditEntry[]> {
    const [rows] = await this.db.getPool().query<RowDataPacket[]>(
      `SELECT id, actor_user_id, actor_role, entity_type, entity_id, action, before_data, after_data, reason, ip, user_agent,
              correlation_id, UNIX_TIMESTAMP(created_at) AS created_at_s
         FROM admin_audit_log WHERE entity_type = ? AND entity_id = ?
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      [entityType, entityId, limit],
    );
    return rows.map(toAudit);
  }

  async listAppHistory(appKey: AppExperienceKey, limit: number): Promise<AuditEntry[]> {
    // Two index range reads (idx_audit_entity), each already bounded by the limit, merged here.
    // A rule never changes app, so "the rules of this app" is exact for their whole trail.
    const cols = `id, actor_user_id, actor_role, entity_type, entity_id, action, before_data, after_data, reason, ip, user_agent,
              correlation_id, created_at, UNIX_TIMESTAMP(created_at) AS created_at_s`;
    const [rows] = await this.db.getPool().query<RowDataPacket[]>(
      `SELECT * FROM (
         (SELECT ${cols} FROM admin_audit_log
           WHERE entity_type = ? AND entity_id = ?
           ORDER BY created_at DESC, id DESC LIMIT ?)
         UNION ALL
         (SELECT ${cols} FROM admin_audit_log
           WHERE entity_type = ? AND entity_id IN (SELECT id FROM app_experience_rules WHERE app_key = ?)
           ORDER BY created_at DESC, id DESC LIMIT ?)
       ) h
       ORDER BY h.created_at DESC, h.id DESC LIMIT ?`,
      [AuditEntityType.APP_CONFIG, appKey, limit, AuditEntityType.RULE, appKey, limit, limit],
    );
    return rows.map(toAudit);
  }
}
