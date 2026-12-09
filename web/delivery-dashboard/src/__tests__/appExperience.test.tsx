import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { appExperienceText, isAppUnavailableError } from "@city-market/shared";
import i18n from "@/i18n";
import { API_BASE_URL } from "@/lib/server-config";
import { ACTIVE_WORK_HOME, ACTIVE_WORK_PATHS, appExperience, webAppExperience } from "@/lib/appExperience";
import { AppExperienceGate } from "@/components/AppExperienceGate";
import apiClient from "@/services/api/client";

// MEM P1-18.9: App Experience in the Delivery dashboard web app (rules are tested in @city-market/shared).

const EN = appExperienceText("en");
const KEY = "DELIVERY_OFFICE";
const ALLOWED = "/deliveries";
const BLOCKED = "/couriers";
const iso = (ms: number) => new Date(ms).toISOString();
const content = (over: Record<string, unknown> = {}) => ({
  titleAr: "صيانة",
  titleEn: "Maintenance",
  bodyAr: "نعود قريباً",
  bodyEn: "Back soon",
  imageUrl: null,
  countdownTo: null,
  ctaLabelAr: null,
  ctaLabelEn: null,
  ctaUrl: null,
  ...over,
});
interface ConfigOptions {
  source?: string;
  allowActiveWork?: boolean;
  endsAt?: string;
  content?: Record<string, unknown>;
  announcement?: unknown;
}
const config = (mode: string, over: ConfigOptions = {}) => {
  const source = over.source ?? (mode === "NORMAL" ? "DEFAULT" : "RULE");
  const rule = mode !== "NORMAL" && source === "RULE";
  return {
    success: true,
    data: {
      appKey: KEY,
      configVersion: 2,
      serverTime: iso(Date.now()),
      effective: {
        mode,
        source,
        blocking: mode !== "NORMAL",
        blockNewWork: mode !== "NORMAL",
        allowActiveWork: over.allowActiveWork ?? true,
        ruleId: rule ? "r1" : null,
        endsAt: over.endsAt ?? null,
        content: rule ? content(over.content) : null,
        forceUpdate: null,
      },
      announcement: over.announcement ?? null,
      upcoming: [],
      nextTransitionAt: null,
      client: { platform: "web", version: null },
      refreshIntervalSeconds: 300,
      maxStaleSeconds: 86400,
    },
  };
};

const calls: { url: string; init: RequestInit }[] = [];
let answer: unknown = config("NORMAL");
const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
  calls.push({ url, init });
  return { status: 200, headers: { get: (k: string) => (k === "ETag" ? '"v"' : null) }, json: async () => answer };
});

const serve = async (body: unknown) => {
  answer = body;
  await act(async () => {
    await appExperience.refresh("socket");
  });
};

const renderAt = (path: string, activeWorkAvailable = true) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <AppExperienceGate activeWorkAvailable={activeWorkAvailable}>
        <Routes>
          <Route path="*" element={<p data-testid="page">page</p>} />
        </Routes>
      </AppExperienceGate>
      <Routes>
        <Route path={ACTIVE_WORK_HOME} element={<span data-testid="at-home" />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchMock);
  await i18n.changeLanguage("en");
  await webAppExperience.start();
});
afterEach(() => cleanup());

describe("config request", () => {
  test("public config of this app: web platform, no version, no credentials, browser revalidation", () => {
    expect(calls[0].url).toBe(`${API_BASE_URL.replace(/\/+$/, "")}/marketing/public/app-config/${KEY}?platform=web`);
    expect(calls[0].init.cache).toBe("no-cache");
    expect(calls[0].init.credentials).toBe("omit");
    expect(calls[0].init.headers).toEqual({ Accept: "application/json" });
  });
});

describe("gate", () => {
  test("NORMAL: the app, no screen", async () => {
    await serve(config("NORMAL"));
    renderAt(BLOCKED);
    expect(screen.getByTestId("page")).toBeTruthy();
    expect(screen.queryByTestId("app-experience-screen")).toBeNull();
  });

  test("MAINTENANCE: full-page screen; the app stays mounted but hidden and inert", async () => {
    await serve(config("MAINTENANCE", { endsAt: iso(Date.now() + 3_600_000) }));
    renderAt(BLOCKED);
    expect(screen.getByRole("alertdialog").getAttribute("dir")).toBe("ltr");
    expect(screen.getByRole("heading").textContent).toBe("Maintenance");
    expect(screen.getByTestId("app-experience-ends-at")).toBeTruthy();
    const content = screen.getByTestId("app-experience-content");
    expect(content.style.display).toBe("none");
    expect(content.hasAttribute("inert")).toBe(true);
    expect(screen.getByTestId("page")).toBeTruthy();
  });

  test("login is gated too", async () => {
    await serve(config("COMING_SOON"));
    renderAt("/login", false);
    expect(screen.getByTestId("app-experience-screen")).toBeTruthy();
    expect(screen.queryByText(EN.openActiveWork)).toBeNull();
  });

  test("Arabic: RTL and the rule's Arabic text", async () => {
    await serve(config("MAINTENANCE"));
    await act(async () => {
      await i18n.changeLanguage("ar");
    });
    renderAt(BLOCKED);
    expect(screen.getByRole("alertdialog").getAttribute("dir")).toBe("rtl");
    expect(screen.getByRole("heading").textContent).toBe("صيانة");
    await act(async () => {
      await i18n.changeLanguage("en");
    });
  });

  test("EMERGENCY: built-in text", async () => {
    await serve(config("MAINTENANCE", { source: "EMERGENCY" }));
    renderAt(BLOCKED);
    expect(screen.getByRole("heading").textContent).toBe("Temporarily unavailable");
  });

  test("active-work path with allowActiveWork: usable, with the limited notice", async () => {
    await serve(config("MAINTENANCE"));
    renderAt(ALLOWED);
    expect(screen.queryByTestId("app-experience-screen")).toBeNull();
    expect(screen.getByTestId("app-experience-limited")).toBeTruthy();
    expect(screen.getByTestId("app-experience-content").style.display).toBe("contents");
  });

  test("allowActiveWork false: active-work path blocked as well", async () => {
    await serve(config("MAINTENANCE", { allowActiveWork: false }));
    renderAt(ALLOWED);
    expect(screen.getByTestId("app-experience-screen")).toBeTruthy();
    expect(screen.queryByText(EN.openActiveWork)).toBeNull();
  });

  test("continue current work → the active-work page", async () => {
    await serve(config("MAINTENANCE"));
    renderAt(BLOCKED);
    fireEvent.click(screen.getByText(EN.openActiveWork));
    expect(screen.getByTestId("at-home")).toBeTruthy();
    expect(ACTIVE_WORK_PATHS.length).toBeGreaterThan(0);
  });

  test("Retry asks the server again", async () => {
    await serve(config("MAINTENANCE"));
    await new Promise((r) => setTimeout(r, 1100));
    renderAt(BLOCKED);
    const before = fetchMock.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByText(EN.retry));
    });
    expect(fetchMock.mock.calls.length).toBe(before + 1);
  });

  test("announcement while not blocked; dismissal hides it", async () => {
    const ann = { ruleId: "a-1", startsAt: iso(Date.now() - 60_000), endsAt: null, dismissible: true, content: content({ titleEn: "News" }) };
    await serve(config("NORMAL", { announcement: ann }));
    renderAt(BLOCKED);
    expect(screen.getByTestId("app-experience-banner").textContent).toContain("News");
    await act(async () => {
      fireEvent.click(screen.getByLabelText(EN.dismiss));
    });
    expect(screen.queryByTestId("app-experience-banner")).toBeNull();
  });

  test("blocked → unblocked by a newer answer", async () => {
    await serve(config("MAINTENANCE"));
    renderAt(BLOCKED);
    expect(screen.getByTestId("app-experience-screen")).toBeTruthy();
    await serve(config("NORMAL"));
    expect(screen.queryByTestId("app-experience-screen")).toBeNull();
  });
});

describe("API client", () => {
  test("X-App-* context headers; 503 app_unavailable → localized + config refresh; other 503s untouched", async () => {
    const seen: Record<string, unknown>[] = [];
    const spy = vi.spyOn(appExperience, "handleApiResponse");
    let status503 = "app_unavailable";
    apiClient.defaults.adapter = async (cfg) => {
      seen.push({ ...cfg.headers });
      return Promise.reject(Object.assign(new Error("503"), { config: cfg, response: { status: 503, data: { success: false, message: status503 }, headers: {}, config: cfg } }));
    };
    const err = await apiClient.get("/anything").catch((e) => e);
    expect(seen[0]["X-App-Key"]).toBe(KEY);
    expect(seen[0]["X-Platform"]).toBe("web");
    expect(seen[0]["X-App-Version"]).toBeUndefined();
    expect(isAppUnavailableError(err)).toBe(true);
    expect(err.response.data.code).toBe("app_unavailable");
    expect(err.response.data.message).toMatch(/paused/i);
    expect(spy).toHaveBeenCalledWith(503, expect.anything());
    status503 = "service_unavailable";
    const other = await apiClient.get("/anything").catch((e) => e);
    expect(isAppUnavailableError(other)).toBe(false);
    expect(other.response.data.message).toBe("service_unavailable");
    spy.mockRestore();
  });
});

describe("socket", () => {
  test("APP_CONFIG_CHANGED is handed to the controller", () => {
    const sources = import.meta.glob("../contexts/SocketContext.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const src = Object.values(sources)[0];
    expect(src).toMatch(/\.on\(["']APP_CONFIG_CHANGED["'],[^)]*\)\s*=>\s*\{\s*appExperience\.handleSocketEvent\(payload\)/);
  });
});
