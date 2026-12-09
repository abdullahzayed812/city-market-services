// Built-in Arabic/English text for App Experience screens (MEM P1-18.3) and the choice
// between a rule's own content and this fallback. Emergencies carry no content (contract §3),
// so their screens always use this text. Platform-neutral: no i18n library involved.

import { AppExperienceContent } from "./resolve.js";
import { AppExperienceGateKind } from "./client-config.js";

export type AppExperienceLanguage = "ar" | "en";

export interface AppExperienceText {
  maintenanceTitle: string;
  maintenanceBody: string;
  comingSoonTitle: string;
  comingSoonBody: string;
  emergencyTitle: string;
  emergencyBody: string;
  forceUpdateTitle: string;
  forceUpdateBody: string;
  updateButton: string;
  retry: string;
  openActiveWork: string;
  limitedNotice: string;
  dismiss: string;
  learnMore: string;
  appUnavailable: string;
  endsAt: string;
  startsIn: string;
  days: string;
  hours: string;
  minutes: string;
  seconds: string;
}

export const APP_EXPERIENCE_TEXT: Record<AppExperienceLanguage, AppExperienceText> = {
  en: {
    maintenanceTitle: "We'll be right back",
    maintenanceBody: "The app is under maintenance. Please try again shortly.",
    comingSoonTitle: "Coming soon",
    comingSoonBody: "We're getting ready. Please check back soon.",
    emergencyTitle: "Temporarily unavailable",
    emergencyBody: "The app is temporarily unavailable. Anything already in progress isn't affected. Please try again later.",
    forceUpdateTitle: "Update required",
    forceUpdateBody: "A newer version of the app is required. Please update to continue.",
    updateButton: "Update now",
    retry: "Try again",
    openActiveWork: "Continue current work",
    limitedNotice: "Only work already in progress is available right now.",
    dismiss: "Dismiss",
    learnMore: "Learn more",
    // Same text as shared/src/locales/en.json "app_unavailable" (server-side catalogue)
    appUnavailable: "New orders and requests are paused right now. Anything already in progress isn't affected. Please try again later.",
    endsAt: "Expected back",
    startsIn: "Starts in",
    days: "d",
    hours: "h",
    minutes: "m",
    seconds: "s",
  },
  ar: {
    maintenanceTitle: "سنعود قريباً",
    maintenanceBody: "التطبيق قيد الصيانة حالياً. يرجى المحاولة بعد قليل.",
    comingSoonTitle: "قريباً",
    comingSoonBody: "نستعد للانطلاق. يرجى العودة قريباً.",
    emergencyTitle: "غير متاح مؤقتاً",
    emergencyBody: "التطبيق غير متاح مؤقتاً. ما هو قيد التنفيذ لن يتأثر. يرجى المحاولة لاحقاً.",
    forceUpdateTitle: "التحديث مطلوب",
    forceUpdateBody: "يلزم تثبيت إصدار أحدث من التطبيق. يرجى التحديث للمتابعة.",
    updateButton: "حدّث الآن",
    retry: "إعادة المحاولة",
    openActiveWork: "متابعة العمل الحالي",
    limitedNotice: "المتاح حالياً هو العمل الجاري فقط.",
    dismiss: "إغلاق",
    learnMore: "اعرف المزيد",
    // Same text as shared/src/locales/ar.json "app_unavailable"
    appUnavailable: "الطلبات الجديدة متوقفة مؤقتاً الآن. ما هو قيد التنفيذ لن يتأثر. يرجى المحاولة لاحقاً.",
    endsAt: "العودة المتوقعة",
    startsIn: "يبدأ خلال",
    days: "ي",
    hours: "س",
    minutes: "د",
    seconds: "ث",
  },
};

/** "ar…" → ar, anything else → en. Arabic is the apps' default, so null/empty → ar. */
export function normalizeAppExperienceLanguage(lang: string | null | undefined): AppExperienceLanguage {
  if (!lang) return "ar";
  return lang.toLowerCase().startsWith("ar") ? "ar" : "en";
}

export const appExperienceTextDirection = (lang: AppExperienceLanguage): "rtl" | "ltr" => (lang === "ar" ? "rtl" : "ltr");

export const appExperienceText = (lang: string | null | undefined): AppExperienceText =>
  APP_EXPERIENCE_TEXT[normalizeAppExperienceLanguage(lang)];

const pick = (lang: AppExperienceLanguage, ar: string | null, en: string | null): string | null => {
  const first = lang === "ar" ? ar : en;
  const second = lang === "ar" ? en : ar;
  return (first && first.trim()) || (second && second.trim()) || null;
};

export interface LocalizedAppExperienceContent {
  title: string;
  body: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  imageUrl: string | null;
  /** ISO-8601 UTC, or null. */
  countdownTo: string | null;
}

const fallbackFor = (gate: AppExperienceGateKind, emergency: boolean, t: AppExperienceText): { title: string; body: string } => {
  if (emergency) return { title: t.emergencyTitle, body: t.emergencyBody };
  switch (gate) {
    case "COMING_SOON":
      return { title: t.comingSoonTitle, body: t.comingSoonBody };
    case "FORCE_UPDATE":
      return { title: t.forceUpdateTitle, body: t.forceUpdateBody };
    default:
      return { title: t.maintenanceTitle, body: t.maintenanceBody };
  }
};

/**
 * Text for a blocking screen in `lang`: the rule's content in that language, else the other
 * language, else the built-in text. Emergency and force update always use built-in text.
 */
export function localizeGateContent(
  view: { gate: AppExperienceGateKind; emergency: boolean; content: AppExperienceContent | null },
  lang: string | null | undefined,
): LocalizedAppExperienceContent {
  const l = normalizeAppExperienceLanguage(lang);
  const fb = fallbackFor(view.gate, view.emergency, APP_EXPERIENCE_TEXT[l]);
  const c = view.emergency || view.gate === "FORCE_UPDATE" ? null : view.content;
  if (!c) return { ...fb, ctaLabel: null, ctaUrl: null, imageUrl: null, countdownTo: null };
  const ctaUrl = c.ctaUrl && c.ctaUrl.trim() ? c.ctaUrl.trim() : null;
  return {
    title: pick(l, c.titleAr, c.titleEn) ?? fb.title,
    body: pick(l, c.bodyAr, c.bodyEn) ?? fb.body,
    ctaUrl,
    ctaLabel: ctaUrl ? pick(l, c.ctaLabelAr, c.ctaLabelEn) ?? APP_EXPERIENCE_TEXT[l].learnMore : null,
    imageUrl: c.imageUrl && c.imageUrl.trim() ? c.imageUrl.trim() : null,
    countdownTo: c.countdownTo,
  };
}

/** Text for an announcement banner, or null when it has neither title nor body. */
export function localizeAnnouncement(
  content: AppExperienceContent,
  lang: string | null | undefined,
): { title: string | null; body: string | null; ctaLabel: string | null; ctaUrl: string | null; imageUrl: string | null } | null {
  const l = normalizeAppExperienceLanguage(lang);
  const title = pick(l, content.titleAr, content.titleEn);
  const body = pick(l, content.bodyAr, content.bodyEn);
  if (!title && !body) return null;
  const ctaUrl = content.ctaUrl && content.ctaUrl.trim() ? content.ctaUrl.trim() : null;
  return {
    title,
    body,
    ctaUrl,
    ctaLabel: ctaUrl ? pick(l, content.ctaLabelAr, content.ctaLabelEn) ?? APP_EXPERIENCE_TEXT[l].learnMore : null,
    imageUrl: content.imageUrl && content.imageUrl.trim() ? content.imageUrl.trim() : null,
  };
}

/** Remaining time as {d,h,m,s} (all ≥ 0), or null when the target has passed or is invalid. */
export function countdownParts(targetMs: number | null, nowMs: number): { days: number; hours: number; minutes: number; seconds: number } | null {
  if (targetMs === null || !Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  let s = Math.floor((targetMs - nowMs) / 1000);
  const days = Math.floor(s / 86_400);
  s -= days * 86_400;
  const hours = Math.floor(s / 3_600);
  s -= hours * 3_600;
  const minutes = Math.floor(s / 60);
  return { days, hours, minutes, seconds: s - minutes * 60 };
}

/** "2d 3h 4m" style text with the language's unit letters (seconds only under one minute). */
export function formatCountdown(parts: { days: number; hours: number; minutes: number; seconds: number }, lang: string | null | undefined): string {
  const t = appExperienceText(lang);
  const out: string[] = [];
  if (parts.days) out.push(`${parts.days}${t.days}`);
  if (parts.days || parts.hours) out.push(`${parts.hours}${t.hours}`);
  out.push(`${parts.minutes}${t.minutes}`);
  if (!parts.days && !parts.hours && !parts.minutes) return `${parts.seconds}${t.seconds}`;
  return out.join(" ");
}
