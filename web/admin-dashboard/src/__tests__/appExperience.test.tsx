import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";

// MEM admin pages (web) against a fake HTTP layer: what each permission set shows, the exact
// requests, confirmation steps, conflicts, and that nothing calls a public/internal availability
// endpoint. Rules and contracts themselves are tested in @city-market/shared and marketing-service.

type Reply = { status?: number; body: unknown };
type Call = { method: string; url: string; params?: Record<string, unknown>; data?: Record<string, unknown> };
const calls: Call[] = [];
let routes: (method: string, url: string) => Reply | undefined = () => undefined;

const respond = async (method: string, url: string, params?: Record<string, unknown>, data?: Record<string, unknown>) => {
    calls.push({ method, url, params, data });
    const r = routes(method, url);
    if (!r) throw Object.assign(new Error("not found"), { response: { status: 404, data: { message: "route_not_found" } } });
    if (r.status && r.status >= 400) throw Object.assign(new Error("http"), { response: { status: r.status, data: r.body } });
    return { data: r.body };
};
vi.mock("@/services/api/axios-instance", () => ({
    default: {
        get: (url: string, cfg?: { params?: Record<string, unknown> }) => respond("GET", url, cfg?.params),
        post: (url: string, data?: Record<string, unknown>) => respond("POST", url, undefined, data),
        put: (url: string, data?: Record<string, unknown>) => respond("PUT", url, undefined, data),
        delete: (url: string, cfg?: { data?: Record<string, unknown> }) => respond("DELETE", url, undefined, cfg?.data),
    },
}));
vi.mock("@/contexts/SocketContext", () => ({ useSocket: () => ({ socket: null, isConnected: true }) }));

import AppExperience from "@/pages/AppExperience";
import AppExperienceApp from "@/pages/AppExperienceApp";

const B = "/marketing/admin/app-experience";
const NOW = new Date().toISOString();
const KEYS = ["CUSTOMER", "MERCHANT", "DELIVERY_OFFICE", "COURIER", "FREE_COURIER"];
const ok = (data: unknown): Reply => ({ body: { success: true, data } });
const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, o) as string;

const config = (appKey: string, over: Record<string, unknown> = {}) => ({
    appKey,
    minVersionAndroid: null,
    minVersionIos: null,
    latestVersionAndroid: null,
    latestVersionIos: null,
    storeUrlAndroid: null,
    storeUrlIos: null,
    emergency: { active: false, mode: "NONE", reason: null, blockNewWork: false, setBy: null, setAt: null },
    configVersion: 4,
    updatedBy: "admin-1",
    updatedAt: NOW,
    ...over,
});
const answer = (appKey: string, mode = "NORMAL", source = "DEFAULT") => ({
    appKey,
    configVersion: 4,
    serverTime: NOW,
    effective: {
        mode,
        source,
        blocking: mode !== "NORMAL",
        blockNewWork: mode !== "NORMAL",
        allowActiveWork: true,
        ruleId: source === "RULE" ? "rule-1" : null,
        endsAt: null,
        content: mode === "NORMAL" ? null : { titleAr: "صيانة", titleEn: "Maintenance", bodyAr: "نص", bodyEn: "Body", imageUrl: null, countdownTo: null, cta: null },
        forceUpdate: null,
    },
    announcement: null,
    upcoming: [],
    nextTransitionAt: null,
    client: { platform: null, version: null },
    refreshIntervalSeconds: 300,
    maxStaleSeconds: 86400,
});
const rule = (over: Record<string, unknown> = {}) => ({
    id: "rule-1",
    appKey: "CUSTOMER",
    mode: "MAINTENANCE",
    status: "DRAFT",
    titleAr: "صيانة",
    titleEn: "Planned maintenance",
    bodyAr: "نص",
    bodyEn: "Body",
    imageUrl: null,
    countdownTo: null,
    ctaLabelAr: null,
    ctaLabelEn: null,
    ctaUrl: null,
    startsAt: new Date(Date.now() + 3_600_000).toISOString(),
    endsAt: new Date(Date.now() + 7_200_000).toISOString(),
    priority: 0,
    allowActiveWork: true,
    blockNewWork: true,
    dismissible: true,
    createdBy: "a",
    updatedBy: "a",
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
});

const backend = (perms: string[], over: (m: string, u: string) => Reply | undefined = () => undefined) => {
    routes = (m, u) => {
        const o = over(m, u);
        if (o) return o;
        if (u === "/auth/admin/permissions/me") return ok({ userId: "admin-1", permissions: perms, available: [] });
        if (m === "GET" && u === B) return ok({ apps: KEYS.map((k) => config(k)) });
        const pv = new RegExp(`^${B}/([A-Z_]+)/preview`).exec(u);
        if (pv) return ok({ at: NOW, includedRuleIds: [], response: answer(pv[1], pv[1] === "MERCHANT" ? "MAINTENANCE" : "NORMAL", pv[1] === "MERCHANT" ? "RULE" : "DEFAULT") });
        const app = new RegExp(`^${B}/([A-Z_]+)$`).exec(u);
        if (m === "GET" && app) return ok({ config: config(app[1]) });
        if (m === "GET" && /\/rules$/.test(u)) return ok({ rules: [rule()], total: 1, limit: 200, offset: 0 });
        if (m === "GET" && /\/audit$|\/history$/.test(u)) return ok({ entries: [] });
        return undefined;
    };
};

const renderAt = (path: string) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
    render(
        <QueryClientProvider client={qc}>
            <MemoryRouter initialEntries={[path]}>
                <Routes>
                    <Route path="/app-experience" element={<AppExperience />} />
                    <Route path="/app-experience/:appKey" element={<AppExperienceApp />} />
                </Routes>
            </MemoryRouter>
        </QueryClientProvider>,
    );
    return qc;
};
// Radix tabs activate on mouse down
const openTab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }));
const writes = () => calls.filter((c) => c.method !== "GET");

beforeAll(async () => {
    await i18n.changeLanguage("en");
});
beforeEach(() => {
    calls.length = 0;
});
afterEach(() => {
    cleanup();
});
afterAll(() => {
    expect(calls.every((c) => !c.url.includes("/internal/") && !c.url.includes("/public/"))).toBe(true);
});

describe("overview", () => {
    test("without APP_CONTROL / APP_EMERGENCY: explains how to get access; no marketing request", async () => {
        backend(["MARKETING_MANAGE"]);
        renderAt("/app-experience");
        expect(await screen.findByText(t("mem.no_access_title"))).toBeTruthy();
        expect(calls.map((c) => c.url)).toEqual(["/auth/admin/permissions/me"]);
    });

    test("the five public apps with the server-computed state; links to details", async () => {
        backend(["APP_EMERGENCY"]);
        renderAt("/app-experience");
        for (const name of ["Customer app", "Vendor app", "Delivery offices", "Office couriers", "Freelance couriers"]) expect(await screen.findByText(name)).toBeTruthy();
        const merchant = screen.getByTestId("mem-app-MERCHANT");
        expect(within(merchant).getAllByText(t("mem.modes.MAINTENANCE")).length).toBeGreaterThan(0);
        expect(within(merchant).getByText(t("mem.sources.RULE"))).toBeTruthy();
        expect(merchant.getAttribute("href")).toBe("/app-experience/MERCHANT");
        expect(calls.filter((c) => c.url.includes("/preview")).map((c) => c.url).sort()).toEqual(KEYS.map((k) => `${B}/${k}/preview`).sort());
        expect(calls.some((c) => c.url.includes("/ADMIN"))).toBe(false);
    });
});

describe("app details", () => {
    test("unknown or ADMIN app key: back to the overview, nothing requested for it", async () => {
        backend(["APP_CONTROL"]);
        renderAt("/app-experience/ADMIN");
        expect(await screen.findByText(t("mem.title"))).toBeTruthy();
        expect(calls.some((c) => c.url.includes("/ADMIN"))).toBe(false);
    });

    test("APP_CONTROL only: no emergency switch; rules and force update are editable", async () => {
        backend(["APP_CONTROL"]);
        renderAt("/app-experience/CUSTOMER");
        expect(await screen.findByText(t("mem.read_only_emergency"))).toBeTruthy();
        expect(screen.queryByTestId("mem-emergency-open")).toBeNull();
        openTab(t("mem.rules.title"));
        expect(await screen.findByText("Planned maintenance")).toBeTruthy();
        expect(screen.getByText(t("mem.rules.new_announcement"))).toBeTruthy();
        expect(screen.getByTestId("mem-rule-schedule-rule-1")).toBeTruthy();
    });

    test("APP_EMERGENCY only: emergency switch; rules and force update read-only", async () => {
        backend(["APP_EMERGENCY"]);
        renderAt("/app-experience/CUSTOMER");
        expect(await screen.findByTestId("mem-emergency-open")).toBeTruthy();
        openTab(t("mem.rules.title"));
        expect(await screen.findByText("Planned maintenance")).toBeTruthy();
        expect(screen.getByText(t("mem.read_only_control"))).toBeTruthy();
        expect(screen.queryByText(t("mem.rules.new_maintenance"))).toBeNull();
        expect(screen.queryByTestId("mem-rule-schedule-rule-1")).toBeNull();
        openTab(t("mem.force_update.title"));
        expect(await screen.findByText(t("mem.force_update.limitation_title"))).toBeTruthy();
        expect(screen.queryByTestId("mem-baseline-save")).toBeNull();
    });
});

describe("emergency", () => {
    test("two steps (form, explicit confirmation) before anything is sent; body has the version read", async () => {
        backend(["APP_EMERGENCY"], (m, u) => (m === "POST" && u === `${B}/COURIER/emergency` ? ok({ config: config("COURIER"), configVersion: 5, cacheInvalidated: true }) : undefined));
        renderAt("/app-experience/COURIER");
        fireEvent.click(await screen.findByTestId("mem-emergency-open"));
        fireEvent.change(screen.getByLabelText(t("mem.emergency.mode")), { target: { value: "COMING_SOON" } });
        fireEvent.change(screen.getByLabelText(t("mem.emergency.reason")), { target: { value: " Payment outage OPS-4711 " } });
        fireEvent.click(screen.getByTestId("mem-emergency-continue"));
        expect(writes()).toHaveLength(0);
        expect(screen.getByText(t("mem.emergency.confirm_on_title", { app: "Office couriers" }))).toBeTruthy();
        fireEvent.click(screen.getByTestId("mem-confirm"));
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0]).toMatchObject({
            method: "POST",
            url: `${B}/COURIER/emergency`,
            data: { mode: "COMING_SOON", reason: "Payment outage OPS-4711", blockNewWork: true, expectedConfigVersion: 4 },
        });
    });

    test("a version conflict re-reads the app and tells the admin", async () => {
        backend(["APP_EMERGENCY"], (m) => (m === "POST" ? { status: 409, body: { success: false, message: "config_version_conflict" } } : undefined));
        renderAt("/app-experience/COURIER");
        fireEvent.click(await screen.findByTestId("mem-emergency-open"));
        fireEvent.change(screen.getByLabelText(t("mem.emergency.reason")), { target: { value: "Payment outage OPS-4711" } });
        fireEvent.click(screen.getByTestId("mem-emergency-continue"));
        const reads = calls.filter((c) => c.url === `${B}/COURIER`).length;
        fireEvent.click(screen.getByTestId("mem-confirm"));
        expect(await screen.findByText(t("mem.conflict"))).toBeTruthy();
        await waitFor(() => expect(calls.filter((c) => c.url === `${B}/COURIER`).length).toBeGreaterThan(reads));
    });
});

describe("rules", () => {
    test("create a scheduled announcement: datetime-local becomes an instant; only the mode's fields", async () => {
        backend(["APP_CONTROL"], (m, u) =>
            m === "POST" && u === `${B}/CUSTOMER/rules` ? { status: 201, body: { success: true, data: { rule: rule(), configVersion: 5, cacheInvalidated: true } } } : undefined,
        );
        renderAt("/app-experience/CUSTOMER");
        await screen.findByText(t("mem.state.computed_by_server"));
        openTab(t("mem.rules.title"));
        fireEvent.click(await screen.findByText(t("mem.rules.new_announcement")));
        fireEvent.change(screen.getByLabelText(t("mem.fields.title_ar")), { target: { value: "إعلان" } });
        fireEvent.change(screen.getByLabelText(t("mem.fields.title_en")), { target: { value: "Notice" } });
        fireEvent.change(screen.getByLabelText(t("mem.fields.body_ar")), { target: { value: "نص" } });
        fireEvent.change(screen.getByLabelText(t("mem.fields.body_en")), { target: { value: "Body" } });
        fireEvent.change(screen.getByLabelText(t("mem.fields.starts_at")), { target: { value: "2031-01-02T10:30" } });
        fireEvent.click(screen.getByTestId("mem-rule-schedule"));
        await waitFor(() => expect(writes()).toHaveLength(1));
        const body = writes()[0].data!;
        expect(body).toMatchObject({ mode: "ANNOUNCEMENT", status: "SCHEDULED", titleEn: "Notice", startsAt: new Date(2031, 0, 2, 10, 30).toISOString(), endsAt: null, dismissible: true, expectedConfigVersion: 4 });
        expect(body).not.toHaveProperty("blockNewWork");
        expect(body).not.toHaveProperty("countdownTo");
    });

    test("a backend validation error is shown in the form, by field", async () => {
        backend(["APP_CONTROL"], (m) => (m === "POST" ? { status: 400, body: { success: false, message: "title_ar_required" } } : undefined));
        renderAt("/app-experience/CUSTOMER");
        await screen.findByText(t("mem.state.computed_by_server"));
        openTab(t("mem.rules.title"));
        fireEvent.click(await screen.findByText(t("mem.rules.new_maintenance")));
        fireEvent.click(screen.getByTestId("mem-rule-draft"));
        expect(await screen.findByText(t("mem.errors.field_required", { field: t("mem.fields.title_ar") }))).toBeTruthy();
    });

    test("schedule and cancel are confirmed first; cancel is a DELETE and the optional reason is sent", async () => {
        backend(["APP_CONTROL"], (m) => (m === "POST" || m === "DELETE" ? ok({ rule: rule(), configVersion: 5, cacheInvalidated: false }) : undefined));
        renderAt("/app-experience/CUSTOMER");
        await screen.findByText(t("mem.state.computed_by_server"));
        openTab(t("mem.rules.title"));
        fireEvent.click(await screen.findByTestId("mem-rule-cancel-rule-1"));
        expect(writes()).toHaveLength(0);
        fireEvent.change(screen.getByLabelText(t("mem.fields.reason")), { target: { value: "Not needed anymore" } });
        fireEvent.click(screen.getByTestId("mem-confirm"));
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0]).toMatchObject({ method: "DELETE", url: `${B}/CUSTOMER/rules/rule-1`, data: { expectedConfigVersion: 4, reason: "Not needed anymore" } });
        fireEvent.click(screen.getByTestId("mem-rule-schedule-rule-1"));
        fireEvent.click(screen.getByTestId("mem-confirm"));
        await waitFor(() => expect(writes()).toHaveLength(2));
        expect(writes()[1]).toMatchObject({ method: "POST", url: `${B}/CUSTOMER/rules/rule-1/schedule`, data: { expectedConfigVersion: 4 } });
    });
});

describe("force update, preview and history", () => {
    test("a minimum above 1.0 is warned and confirmed; only changed fields are sent", async () => {
        backend(["APP_CONTROL"], (m) => (m === "PUT" ? ok({ config: config("CUSTOMER"), configVersion: 5, cacheInvalidated: true }) : undefined));
        renderAt("/app-experience/CUSTOMER");
        await screen.findByText(t("mem.state.computed_by_server"));
        openTab(t("mem.force_update.title"));
        fireEvent.change(await screen.findByLabelText(t("mem.fields.min_version_ios")), { target: { value: "1.2" } });
        expect(screen.getByText(t("mem.force_update.affects_all", { platforms: "iOS" }))).toBeTruthy();
        fireEvent.click(screen.getByTestId("mem-baseline-save"));
        expect(writes()).toHaveLength(0);
        fireEvent.click(screen.getByTestId("mem-confirm"));
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0]).toMatchObject({ method: "PUT", url: `${B}/CUSTOMER`, data: { minVersionIos: "1.2", expectedConfigVersion: 4 } });
    });

    test("preview asks the server with platform, version and instant", async () => {
        backend(["APP_EMERGENCY"]);
        renderAt("/app-experience/CUSTOMER");
        await screen.findByText(t("mem.state.computed_by_server"));
        openTab(t("mem.preview.title"));
        fireEvent.change(await screen.findByLabelText(t("mem.fields.platform")), { target: { value: "ios" } });
        fireEvent.change(screen.getByLabelText(t("mem.fields.version")), { target: { value: "1.0" } });
        fireEvent.change(screen.getByLabelText(t("mem.fields.at")), { target: { value: "2031-01-02T10:30" } });
        fireEvent.click(screen.getByTestId("mem-preview-run"));
        const at = encodeURIComponent(new Date(2031, 0, 2, 10, 30).toISOString());
        await waitFor(() => expect(calls.some((c) => c.url === `${B}/CUSTOMER/preview?platform=ios&version=1.0&at=${at}`)).toBe(true));
        expect(await screen.findAllByTestId("mem-preview-result")).toBeTruthy();
    });

    test("history lists what the server recorded, with no way to edit it", async () => {
        backend(["APP_EMERGENCY"], (_m, u) =>
            u === `${B}/CUSTOMER/history`
                ? ok({
                      entries: [
                          {
                              id: "a1",
                              actorUserId: "admin-7",
                              actorRole: "ADMIN",
                              entityType: "APP_EXPERIENCE_RULE",
                              entityId: "rule-1",
                              action: "RULE_CANCEL",
                              before: { status: "SCHEDULED", configVersion: 3 },
                              after: { status: "CANCELLED", configVersion: 4 },
                              reason: "Event postponed",
                              correlationId: null,
                              ip: null,
                              userAgent: null,
                              createdAt: NOW,
                          },
                      ],
                  })
                : undefined,
        );
        renderAt("/app-experience/CUSTOMER");
        await screen.findByText(t("mem.state.computed_by_server"));
        openTab(t("mem.history.title"));
        expect(await screen.findByText(t("mem.history.actions.RULE_CANCEL"))).toBeTruthy();
        expect(screen.getByText(/Event postponed/)).toBeTruthy();
        expect(screen.getByText("status: SCHEDULED → CANCELLED")).toBeTruthy();
        const panel = screen.getByRole("tabpanel");
        expect(within(panel).queryAllByRole("textbox")).toHaveLength(0);
        expect(within(panel).queryAllByRole("button")).toHaveLength(0);
        expect(calls.find((c) => c.url.endsWith("/history"))!.params).toEqual({ limit: 200 });
    });
});

