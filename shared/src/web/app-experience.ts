/// <reference lib="dom" />
// Headless App Experience integration for the browser (MEM P1-18.8). Wraps the shared
// controller with:
//   - fetch(..., { cache: "no-cache" }): the browser always revalidates with the server (its
//     own ETag/If-None-Match), so neither the browser HTTP cache nor an intermediary can keep
//     an obsolete answer (public, max-age=30) alive. No credentials, no custom headers: the
//     request is a CORS "simple" GET (no preflight).
//   - localStorage persistence (memory fallback when storage is blocked)
//   - visibilitychange (hidden → no polling; visible → one refresh), online, pageshow (bfcache)
// React binding: useSyncExternalStore(controller.subscribe, controller.getSnapshot).

import { AppExperienceKey, ClientPlatform } from "../enums/app-experience.enum.js";
import { buildAppConfigPath } from "../utils/app-experience/client-config.js";
import {
  AppConfigFetchRequest,
  AppConfigFetchResult,
  AppExperienceController,
  AppExperienceControllerOptions,
  AppExperienceStorage,
} from "../utils/app-experience/client-controller.js";

export interface WebAppExperienceOptions {
  appKey: AppExperienceKey;
  /** API base, e.g. "https://citymarket.tech/api/v1" (the app's API_BASE_URL). */
  apiBaseUrl: string;
  storage?: AppExperienceStorage;
  fetchImpl?: typeof fetch;
  doc?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
  /** Extra controller options (tests: clock, timers, timeouts). */
  controller?: Partial<Omit<AppExperienceControllerOptions, "appKey" | "platform" | "fetchConfig" | "storage">>;
}

/** localStorage, or an in-memory map when it is unavailable (private mode, blocked storage). */
export function browserAppExperienceStorage(): AppExperienceStorage {
  const memory = new Map<string, string>();
  const ls = (): Storage | null => {
    try {
      return typeof localStorage !== "undefined" ? localStorage : null;
    } catch {
      return null;
    }
  };
  return {
    getItem: (k) => {
      try {
        return ls()?.getItem(k) ?? memory.get(k) ?? null;
      } catch {
        return memory.get(k) ?? null;
      }
    },
    setItem: (k, v) => {
      memory.set(k, v);
      try {
        ls()?.setItem(k, v);
      } catch {
        // quota / blocked: memory only
      }
    },
    removeItem: (k) => {
      memory.delete(k);
      try {
        ls()?.removeItem(k);
      } catch {
        // ignore
      }
    },
  };
}

export function createBrowserConfigFetcher(apiBaseUrl: string, fetchImpl: typeof fetch = (...a) => fetch(...a)) {
  const base = apiBaseUrl.replace(/\/+$/, "");
  return async (req: AppConfigFetchRequest): Promise<AppConfigFetchResult> => {
    const res = await fetchImpl(`${base}${buildAppConfigPath(req.appKey, { platform: ClientPlatform.WEB })}`, {
      method: "GET",
      cache: "no-cache",
      credentials: "omit",
      headers: { Accept: "application/json" },
      signal: req.signal as AbortSignal | undefined,
    });
    let body: unknown;
    try {
      body = res.status === 304 ? undefined : await res.json();
    } catch {
      body = undefined;
    }
    return { status: res.status, body, etag: res.headers.get("ETag"), retryAfter: res.headers.get("Retry-After") };
  };
}

export interface WebAppExperience {
  controller: AppExperienceController;
  /** Starts the controller and the browser listeners; resolves when ready (≤ startup timeout). */
  start(): Promise<void>;
  /** Removes the browser listeners and stops the controller. */
  dispose(): void;
}

export function createWebAppExperience(o: WebAppExperienceOptions): WebAppExperience {
  const doc = o.doc ?? (typeof document !== "undefined" ? document : undefined);
  const win = o.win ?? (typeof window !== "undefined" ? window : undefined);
  const controller = new AppExperienceController({
    ...o.controller,
    appKey: o.appKey,
    platform: ClientPlatform.WEB,
    version: null,
    storage: o.storage ?? browserAppExperienceStorage(),
    fetchConfig: createBrowserConfigFetcher(o.apiBaseUrl, o.fetchImpl),
  });
  let installed = false;
  const onVisibility = () => controller.setActive(doc?.visibilityState !== "hidden");
  const onOnline = () => void controller.refresh("online");
  const onPageShow = (e: Event) => {
    if ((e as PageTransitionEvent).persisted) void controller.refresh("foreground");
  };
  return {
    controller,
    start() {
      if (!installed) {
        installed = true;
        doc?.addEventListener("visibilitychange", onVisibility);
        win?.addEventListener("online", onOnline);
        win?.addEventListener("pageshow", onPageShow);
        if (doc?.visibilityState === "hidden") controller.setActive(false);
      }
      return controller.start();
    },
    dispose() {
      if (installed) {
        doc?.removeEventListener("visibilitychange", onVisibility);
        win?.removeEventListener("online", onOnline);
        win?.removeEventListener("pageshow", onPageShow);
        installed = false;
      }
      controller.stop();
    },
  };
}
