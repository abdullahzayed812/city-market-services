import { RowDataPacket } from "mysql2/promise";
import { AppExperienceKey, AppExperienceRuleMode, AppExperienceRuleStatus } from "@city-market/shared";
import { IDatabase } from "@city-market/shared/node";
import { AppExperienceRule } from "../../core/entities/app-experience-rule.entity";
import { IAppExperienceRuleRepository } from "../../core/interfaces/app-experience-rule.repository";

// Upper bound on rows read per app. Rows come earliest start first, so the rules active now
// (start <= now) always come before upcoming ones; only far-future rules could be cut off.
export const MAX_LIVE_RULES = 500;

// UNIX_TIMESTAMP() on a TIMESTAMP column gives the true epoch whatever the session time zone,
// and FROM_UNIXTIME(?) is compared in that same session zone, so the window filter and the
// values are both time-zone independent (mysql2's default 'local' Date parsing is not).
const COLUMNS = `id, app_key, mode, status, UNIX_TIMESTAMP(starts_at) AS starts_at_s, UNIX_TIMESTAMP(ends_at) AS ends_at_s,
  priority, allow_active_work, block_new_work, dismissible, title_ar, title_en, body_ar, body_en, image_url,
  UNIX_TIMESTAMP(countdown_to) AS countdown_to_s, cta_label_ar, cta_label_en, cta_url`;

const epochMs = (v: unknown): number | null => (v === null || v === undefined ? null : Math.round(Number(v) * 1000));

export const toLiveRule = (r: RowDataPacket): AppExperienceRule => ({
  id: r.id,
  appKey: r.app_key as AppExperienceKey,
  mode: r.mode as AppExperienceRuleMode,
  status: r.status as AppExperienceRuleStatus,
  startsAt: epochMs(r.starts_at_s)!,
  endsAt: epochMs(r.ends_at_s),
  priority: Number(r.priority),
  allowActiveWork: Boolean(r.allow_active_work),
  blockNewWork: Boolean(r.block_new_work),
  dismissible: Boolean(r.dismissible),
  titleAr: r.title_ar ?? null,
  titleEn: r.title_en ?? null,
  bodyAr: r.body_ar ?? null,
  bodyEn: r.body_en ?? null,
  imageUrl: r.image_url ?? null,
  countdownTo: epochMs(r.countdown_to_s),
  ctaLabelAr: r.cta_label_ar ?? null,
  ctaLabelEn: r.cta_label_en ?? null,
  ctaUrl: r.cta_url ?? null,
});

/** The one live-rules query (public read path, preview, and the P1-07 effective-state check). */
export const LIVE_RULES_SQL = `SELECT ${COLUMNS} FROM app_experience_rules
        WHERE app_key = ? AND status = 'SCHEDULED' AND (ends_at IS NULL OR ends_at > FROM_UNIXTIME(?))
        ORDER BY starts_at ASC, id ASC
        LIMIT ${MAX_LIVE_RULES}`;
export const liveRulesParams = (appKey: AppExperienceKey, nowMs: number) => [appKey, Math.floor(nowMs / 1000)];

// Read side only. Writes arrive with the admin API (P1-06).
export class AppExperienceRuleRepository implements IAppExperienceRuleRepository {
  constructor(private readonly db: Pick<IDatabase, "getPool">) {}

  async findLiveByAppKey(appKey: AppExperienceKey, nowMs: number): Promise<AppExperienceRule[]> {
    const [rows] = await this.db.getPool().query<RowDataPacket[]>(LIVE_RULES_SQL, liveRulesParams(appKey, nowMs));
    return rows.map(toLiveRule);
  }
}
