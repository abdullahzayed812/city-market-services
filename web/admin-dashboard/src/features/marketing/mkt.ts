import { useMemo } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
    MarketingAdminQueryKeys,
    MarketingHomeLayoutError,
    MemAdminQueryKeys,
    createMarketingAdminApi,
    isMarketingConflict,
    isMemPermissionProblem,
    marketingAdminCapabilities,
    memAdminError,
} from "@city-market/shared";
import axiosInstance from "@/services/api/axios-instance";
import { adminApi } from "@/services/api/admin-api";
import i18n from "@/i18n";
import { memApi } from "@/features/app-experience/mem";

// Marketing platform admin (web): campaigns, ads and placements, offer review, homepage.
// Same client as the admin mobile app (@city-market/shared marketing admin-client).
// marketing-service enforces every rule and permission; this UI only reflects them.

export const mktApi = createMarketingAdminApi(axiosInstance);

const R = MarketingAdminQueryKeys.root;
export const mktKeys = {
    root: [R] as const,
    campaigns: (status: string) => [R, "campaigns", status] as const,
    campaign: (id: string) => [R, "campaign", id] as const,
    placements: [R, "placements"] as const,
    ads: (placementKey: string, status: string) => [R, "ads", placementKey, status] as const,
    adStats: (ids: string) => [R, "adStats", ids] as const,
    offers: (status: string, campaignId: string) => [R, "offers", status, campaignId] as const,
    offer: (id: string) => [R, "offer", id] as const,
    home: [R, "home"] as const,
    homeVersions: [R, "homeVersions"] as const,
};

/** Fallback when the socket is down (marketing events refresh sooner). */
export const MKT_POLL_MS = 60_000;

export const useMktPermissions = () => {
    // Same endpoint and cache entry as App Experience (the admin's permissions from auth_db)
    const q = useQuery({ queryKey: [MemAdminQueryKeys.permissions], queryFn: memApi.myPermissions, staleTime: 30_000 });
    return { ...q, caps: marketingAdminCapabilities(q.data?.permissions) };
};

export const mktErrorText = (err: unknown): string => {
    if (err instanceof MarketingHomeLayoutError) return i18n.t("mkt.errors.invalid_home_layout");
    const { code } = memAdminError(err);
    const key = `mkt.errors.${code}`;
    if (i18n.exists(key)) return i18n.t(key);
    if (i18n.exists(`mem.errors.${code}`)) return i18n.t(`mem.errors.${code}`);
    return `${i18n.t("common.error")} (${code})`;
};

/** After a failed write: a conflict re-reads; a permission problem re-reads permissions. */
export const handleMktWriteError = (err: unknown, qc: QueryClient): string => {
    if (isMarketingConflict(err)) {
        qc.invalidateQueries({ queryKey: [R] });
        return i18n.t("mkt.conflict");
    }
    if (isMemPermissionProblem(err)) {
        qc.invalidateQueries({ queryKey: [MemAdminQueryKeys.permissions] });
        return `${mktErrorText(err)} ${i18n.t("mem.permission_hint")}`;
    }
    return mktErrorText(err);
};

export const isAr = () => i18n.language.startsWith("ar");
export const pick = (ar: string | null | undefined, en: string | null | undefined) => (isAr() ? ar || en : en || ar) ?? "";
export const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(i18n.language) : "—");
export const money = (n: number) => n.toLocaleString(i18n.language, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A copy of `obj` without `keys` (server-owned fields that an input must not carry). */
export const omit = <T extends object, K extends keyof T>(obj: T, keys: readonly K[]): Omit<T, K> => {
    const out = { ...obj };
    for (const k of keys) delete out[k];
    return out;
};

// Pickers for campaign eligibility, ad destinations and homepage sections
export const useStoreOptions = () => {
    const q = useQuery({ queryKey: [R, "lookup", "vendors"], queryFn: async () => (await adminApi.getVendors("APPROVED")).data.data ?? [], staleTime: 5 * 60_000 });
    return useMemo(() => (q.data ?? []).map((v) => ({ id: v.id, label: v.shopName })), [q.data]);
};

export const useCategoryOptions = () => {
    const q = useQuery({ queryKey: [R, "lookup", "categories"], queryFn: async () => (await adminApi.getCategories()).data.data ?? [], staleTime: 5 * 60_000 });
    return useMemo(() => (q.data ?? []).filter((c) => String(c.type) === "GLOBAL").map((c) => ({ id: c.id, label: c.name })), [q.data]);
};
