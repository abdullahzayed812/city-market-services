import { AppExperienceKey, AppExperienceRuleMode, AppExperienceRuleStatus } from "@city-market/shared";

// The fields of one app_experience_rules row that resolution and the public read need.
// Instants are epoch milliseconds read with UNIX_TIMESTAMP(), so they never depend on the
// MySQL session or Node process time zone. Admin-only columns (created_by, updated_by,
// timestamps) are deliberately not read on this path.
export interface AppExperienceRule {
  id: string;
  appKey: AppExperienceKey;
  mode: AppExperienceRuleMode;
  status: AppExperienceRuleStatus;
  startsAt: number;
  endsAt: number | null;
  priority: number;
  allowActiveWork: boolean;
  blockNewWork: boolean;
  dismissible: boolean;
  titleAr: string | null;
  titleEn: string | null;
  bodyAr: string | null;
  bodyEn: string | null;
  imageUrl: string | null;
  countdownTo: number | null;
  ctaLabelAr: string | null;
  ctaLabelEn: string | null;
  ctaUrl: string | null;
}
