/* eslint-disable @typescript-eslint/no-explicit-any -- fake HTTP bodies are loosely typed */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";

// Marketing admin (web) against a fake HTTP layer: tabs per permission, offer review (prices,
// required reasons, reviewed revision), campaign actions, homepage draft save / server issues.
// The rules themselves are tested in @city-market/shared and marketing-service.

type Reply = { status?: number; body: unknown };
type Call = { method: string; url: string; params?: Record<string, unknown>; data?: any };
const calls: Call[] = [];
let routes: (method: string, url: string, data?: any) => Reply | undefined = () => undefined;

const respond = async (method: string, url: string, params?: Record<string, unknown>, data?: any) => {
    calls.push({ method, url, params, data });
    const r = routes(method, url, data);
    if (!r) throw Object.assign(new Error("not found"), { response: { status: 404, data: { message: "route_not_found" } } });
    if (r.status && r.status >= 400) throw Object.assign(new Error("http"), { response: { status: r.status, data: r.body } });
    return { data: r.body };
};
vi.mock("@/services/api/axios-instance", () => ({
    default: {
        get: (url: string, cfg?: { params?: Record<string, unknown> }) => respond("GET", url, cfg?.params),
        post: (url: string, data?: unknown) => respond("POST", url, undefined, data),
        put: (url: string, data?: unknown) => respond("PUT", url, undefined, data),
        delete: (url: string, cfg?: { data?: unknown }) => respond("DELETE", url, undefined, cfg?.data),
    },
}));
vi.mock("@/contexts/SocketContext", () => ({ useSocket: () => ({ socket: null, isConnected: true }) }));
vi.mock("@/services/api/admin-api", () => ({
    adminApi: {
        getVendors: async () => ({ data: { data: [{ id: "v-1", shopName: "Shop A" }] } }),
        getCategories: async () => ({ data: { data: [{ id: "c-1", name: "Fruit", type: "GLOBAL" }] } }),
    },
}));

import Marketing from "@/pages/Marketing";

const M = "/marketing/admin/marketing";
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const ok = (data: unknown): Reply => ({ body: { success: true, data } });
const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, o) as string;

const offer = (over: Record<string, unknown> = {}) => ({
    id: "o-1",
    campaignId: "c-1",
    campaign: { id: "c-1", titleAr: "الربيع", titleEn: "Spring", offerKind: "STANDARD", endsAt: iso(NOW + 9e8) },
    vendorId: "v-1",
    status: "PENDING_REVIEW",
    displayStatus: "PENDING_REVIEW",
    revision: 3,
    startsAt: iso(NOW),
    endsAt: iso(NOW + 4e8),
    titleAr: null,
    titleEn: "Spring deal",
    descriptionAr: null,
    descriptionEn: null,
    imageKey: null,
    imageUrl: null,
    pauseReason: null,
    reviewNote: null,
    reviewedAt: null,
    submittedAt: iso(NOW),
    updatedAt: iso(NOW),
    items: [{ id: "i-1", vendorProductId: "p-1", productName: "Rice", globalCategoryId: null, measurementType: "UNIT", discountType: "PERCENTAGE", discountValue: 20, referencePrice: 10, salePrice: 8, discountPct: 20 }],
    ...over,
});
const detail = (priceOk = true, over: Record<string, unknown> = {}) => ({
    ...offer(over),
    vendorUserId: "u-1",
    reviewedBy: null,
    currentProducts: [{ vendorProductId: "p-1", exists: true, currentPrice: priceOk ? 10 : 12, isAvailable: true, imageUrl: null, priceMatchesReference: priceOk }],
    history: [{ id: "h-1", action: "SUBMITTED", status: "PENDING_REVIEW", revision: 3, note: null, actorUserId: "u-1", actorRole: "VENDOR", createdAt: iso(NOW) }],
});
const campaign = (over: Record<string, unknown> = {}) => ({
    id: "c-1",
    titleAr: "الربيع",
    titleEn: "Spring",
    descriptionAr: null,
    descriptionEn: null,
    objectivesAr: null,
    objectivesEn: null,
    instructionsAr: null,
    instructionsEn: null,
    termsAr: null,
    termsEn: null,
    benefitsAr: null,
    benefitsEn: null,
    bannerImageKey: null,
    bannerImageUrl: null,
    offerKind: "STANDARD",
    startsAt: iso(NOW + 1e8),
    endsAt: iso(NOW + 9e8),
    participationDeadline: iso(NOW + 5e8),
    minDiscountPct: 5,
    maxDiscountPct: 30,
    maxProductsPerVendor: null,
    eligibleVendorTypes: [],
    eligibleVendorIds: [],
    eligibleCategoryIds: [],
    customerVisible: true,
    featured: false,
    status: "DRAFT",
    displayStatus: "DRAFT",
    participationOpen: false,
    revision: 1,
    publishedAt: null,
    createdAt: iso(NOW),
    updatedAt: iso(NOW),
    ...over,
});
const draft = { appKey: "CUSTOMER", sections: [{ id: "00000000-0000-4000-8000-000000000002", type: "SEARCH", enabled: true, title: null, style: "LIST", limit: 1, source: { kind: "NONE" }, visibility: {}, showSeeAll: false }], draftRevision: 0, publishedVersion: null, updatedAt: null, isDefault: true };

let priceOk = true;
const backend = (perms: string[], over: (m: string, u: string, d?: any) => Reply | undefined = () => undefined) => {
    routes = (m, u, d) => {
        const o = over(m, u, d);
        if (o) return o;
        if (u === "/auth/admin/permissions/me") return ok({ userId: "admin-1", permissions: perms, available: [] });
        if (m === "GET" && u === `${M}/offers`) return ok({ items: [offer()], total: 1 });
        if (m === "GET" && u === `${M}/offers/o-1`) return ok(detail(priceOk));
        if (m === "POST" && /\/offers\/o-1\/(approve|reject|pause|resume)$/.test(u)) return ok(detail(true, { status: "APPROVED", displayStatus: "ACTIVE", revision: 4 }));
        if (m === "GET" && u === `${M}/campaigns`) return ok({ items: [campaign()], total: 1 });
        if (m === "POST" && u === `${M}/campaigns/c-1/publish`) return ok(campaign({ status: "PUBLISHED", revision: 2 }));
        if (m === "GET" && u === `${M}/home`) return ok(draft);
        if (m === "GET" && u === `${M}/home/versions`) return ok([]);
        if (m === "GET" && u === `${M}/placements`) return ok([]);
        if (m === "GET" && u === `${M}/ads`) return ok({ items: [], total: 0 });
        return undefined;
    };
};

const renderAt = (path: string) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
    render(
        <QueryClientProvider client={qc}>
            <MemoryRouter initialEntries={[path]}>
                <Routes>
                    <Route path="/marketing" element={<Marketing />} />
                </Routes>
            </MemoryRouter>
        </QueryClientProvider>,
    );
};
const writes = () => calls.filter((c) => c.method !== "GET");

beforeAll(async () => {
    await i18n.changeLanguage("en");
});
beforeEach(() => {
    calls.length = 0;
    priceOk = true;
});
afterEach(() => cleanup());

describe("access", () => {
    test("no marketing permission: no access, only the permission read", async () => {
        backend(["APP_CONTROL"]);
        renderAt("/marketing");
        expect(await screen.findByText(t("mem.no_access_title"))).toBeTruthy();
        expect(calls.map((c) => c.url)).toEqual(["/auth/admin/permissions/me"]);
    });

    test("MARKETING_APPROVE only: offers and campaigns tabs; no ads/homepage; campaign actions hidden", async () => {
        backend(["MARKETING_APPROVE"]);
        renderAt("/marketing?tab=home");
        expect(await screen.findByTestId("mkt-tab-offers")).toBeTruthy();
        expect(screen.getByTestId("mkt-tab-campaigns")).toBeTruthy();
        expect(screen.queryByTestId("mkt-tab-ads")).toBeNull();
        expect(screen.queryByTestId("mkt-tab-home")).toBeNull();
        // ?tab=home is not allowed: falls back to the offers queue
        expect(await screen.findByTestId("offer-row-o-1")).toBeTruthy();
        expect(calls.some((c) => c.url === `${M}/home`)).toBe(false);
    });

    test("MARKETING_MANAGE only: offers are read-only", async () => {
        backend(["MARKETING_MANAGE"]);
        renderAt("/marketing?tab=offers&offer=o-1");
        expect(await screen.findByTestId("offer-review")).toBeTruthy();
        expect(screen.getByText(t("mkt.offers.read_only"))).toBeTruthy();
        expect(screen.queryByTestId("offer-approve")).toBeNull();
        expect(screen.queryByTestId("offer-reject")).toBeNull();
    });
});

describe("offer review", () => {
    test("approve sends the reviewed revision; prices shown side by side", async () => {
        backend(["MARKETING_APPROVE"]);
        renderAt("/marketing?tab=offers&offer=o-1");
        const panel = await screen.findByTestId("offer-review");
        expect(within(panel).getByText(t("mkt.offers.prices_match"))).toBeTruthy();
        fireEvent.click(within(panel).getByTestId("offer-approve"));
        fireEvent.click(await screen.findByTestId("mkt-confirm"));
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0]).toMatchObject({ method: "POST", url: `${M}/offers/o-1/approve`, data: { expectedRevision: 3 } });
    });

    test("a changed price blocks approval", async () => {
        priceOk = false;
        backend(["MARKETING_APPROVE"]);
        renderAt("/marketing?tab=offers&offer=o-1");
        const panel = await screen.findByTestId("offer-review");
        expect(within(panel).getByText(t("mkt.offers.price_mismatch"))).toBeTruthy();
        expect((within(panel).getByTestId("offer-approve") as HTMLButtonElement).disabled).toBe(true);
    });

    test("reject needs a real reason, which is sent to the merchant", async () => {
        backend(["MARKETING_APPROVE"]);
        renderAt("/marketing?tab=offers&offer=o-1");
        fireEvent.click(await screen.findByTestId("offer-reject"));
        const confirm = (await screen.findByTestId("mkt-confirm")) as HTMLButtonElement;
        expect(confirm.disabled).toBe(true);
        fireEvent.change(screen.getByTestId("mkt-note"), { target: { value: "Images are blurry" } });
        expect(confirm.disabled).toBe(false);
        fireEvent.click(confirm);
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0]).toMatchObject({ url: `${M}/offers/o-1/reject`, data: { expectedRevision: 3, note: "Images are blurry" } });
    });

    test("a stale decision (409) tells the admin and re-reads", async () => {
        backend(["MARKETING_APPROVE"], (m, u) => (m === "POST" && u.endsWith("/approve") ? { status: 409, body: { message: "revision_conflict" } } : undefined));
        renderAt("/marketing?tab=offers&offer=o-1");
        fireEvent.click(await screen.findByTestId("offer-approve"));
        fireEvent.click(await screen.findByTestId("mkt-confirm"));
        expect(await screen.findByText(t("mkt.conflict"))).toBeTruthy();
        await waitFor(() => expect(calls.filter((c) => c.url === `${M}/offers/o-1`).length).toBeGreaterThan(1));
    });
});

describe("campaigns", () => {
    test("publish asks first and sends the revision", async () => {
        backend(["MARKETING_MANAGE"]);
        renderAt("/marketing?tab=campaigns");
        fireEvent.click(await screen.findByTestId("campaign-publish"));
        fireEvent.click(await screen.findByTestId("mkt-confirm"));
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0]).toMatchObject({ url: `${M}/campaigns/c-1/publish`, data: { expectedRevision: 1 } });
    });
});

describe("homepage", () => {
    test("add a section, save the draft (revision 0 first); publish waits for a saved draft", async () => {
        backend(["MARKETING_MANAGE"], (m, u, d) => (m === "PUT" && u === `${M}/home` ? ok({ ...draft, sections: d.sections, draftRevision: 1, isDefault: false }) : undefined));
        renderAt("/marketing?tab=home");
        await screen.findByTestId("home-section-0");
        expect((screen.getByTestId("home-publish") as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByText(t("mkt.home.add")));
        fireEvent.click(await screen.findByTestId("home-add-OFFERS"));
        // The editor opens for the new section; give it a title in both languages
        const inputs = await screen.findAllByRole("textbox");
        fireEvent.change(inputs[0], { target: { value: "عروض" } });
        fireEvent.change(inputs[1], { target: { value: "Deals" } });
        fireEvent.click(screen.getByTestId("section-apply"));
        expect(screen.getByText(t("mkt.home.unsaved"))).toBeTruthy();
        fireEvent.click(screen.getByTestId("home-save"));
        await waitFor(() => expect(writes()).toHaveLength(1));
        const put = writes()[0];
        expect(put).toMatchObject({ method: "PUT", url: `${M}/home`, data: { expectedRevision: 0 } });
        expect(put.data.sections.map((s: any) => s.type)).toEqual(["SEARCH", "OFFERS"]);
        expect(put.data.sections[1]).toMatchObject({ title: { ar: "عروض", en: "Deals" }, source: { kind: "OFFERS", mode: "ALL_ACTIVE" } });
        await waitFor(() => expect((screen.getByTestId("home-publish") as HTMLButtonElement).disabled).toBe(false));
    });

    test("server-side layout problems are shown on the section", async () => {
        backend(["MARKETING_MANAGE"], (m, u) =>
            m === "PUT" && u === `${M}/home` ? { status: 400, body: { success: false, message: "invalid_home_layout", data: { issues: [{ index: 0, field: "title", code: "title_required" }] } } } : undefined,
        );
        renderAt("/marketing?tab=home");
        await screen.findByTestId("home-section-0");
        fireEvent.click(screen.getByLabelText(t("mkt.home.down"), { selector: "button" }));
        // one section only: moving is a no-op, so toggle it instead to make the draft dirty
        fireEvent.click(within(screen.getByTestId("home-section-0")).getByRole("checkbox"));
        fireEvent.click(screen.getByTestId("home-save"));
        expect(await screen.findByText(t("mkt.errors.invalid_home_layout"))).toBeTruthy();
        expect(within(screen.getByTestId("home-section-0")).getByText(/title_required|title in both languages/)).toBeTruthy();
    });
});
