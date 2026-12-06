// Headers every gated client sends on API calls (MEM Phase 01). They are informational
// (analytics, debugging). Backend enforcement never trusts them: it keys on the caller's
// role/profile, because headers are spoofable and old builds don't send them.
export const APP_EXPERIENCE_HEADERS = {
  APP_KEY: "X-App-Key",
  APP_VERSION: "X-App-Version",
  PLATFORM: "X-Platform",
} as const;

export type AppExperienceHeaderName = (typeof APP_EXPERIENCE_HEADERS)[keyof typeof APP_EXPERIENCE_HEADERS];
