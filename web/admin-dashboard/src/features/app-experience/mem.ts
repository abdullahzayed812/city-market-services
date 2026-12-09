import { useEffect, useMemo } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
    AppExperienceKey,
    AppExperienceRuleStatus,
    MEM_ADMIN_APPS,
    MemAdminQueryKeys,
    createMemAdminApi,
    isMemConfigConflict,
    isMemPermissionProblem,
    memAdminCapabilities,
    memAdminError,
    memAppSummary,
    memErrorKey,
    type MemAdminPreviewQuery,
} from "@city-market/shared";
import axiosInstance from "@/services/api/axios-instance";
import i18n from "@/i18n";

// MEM admin (web). Same contract and helpers as the admin mobile app (@city-market/shared
// admin-client). marketing-service validates every write, enforces APP_CONTROL / APP_EMERGENCY
// and computes every effective state (preview endpoint). This dashboard never calls the public
// or internal availability endpoints and is never gated by them.

export const memApi = createMemAdminApi(axiosInstance);

const R = MemAdminQueryKeys.root;
export const memKeys = {
    apps: [R, "apps"] as const,
    overviewPreviews: [R, "overviewPreviews"] as const,
    app: (k: AppExperienceKey) => [R, "app", k] as const,
    preview: (k: AppExperienceKey, q: MemAdminPreviewQuery = {}) => [R, "preview", k, q] as const,
    rules: (k: AppExperienceKey, status: AppExperienceRuleStatus | null) => [R, "rules", k, status ?? "ALL"] as const,
    rule: (k: AppExperienceKey, id: string) => [R, "rule", k, id] as const,
    ruleAudit: (k: AppExperienceKey, id: string) => [R, "ruleAudit", k, id] as const,
    history: (k: AppExperienceKey) => [R, "history", k] as const,
};

/** Fallback when the socket is down: re-read every minute (socket events refresh sooner). */
export const MEM_POLL_MS = 60_000;

export const useMemPermissions = () => {
    const q = useQuery({ queryKey: [MemAdminQueryKeys.permissions], queryFn: memApi.myPermissions, staleTime: 30_000 });
    const caps = useMemo(() => memAdminCapabilities(q.data?.permissions), [q.data]);
    return { ...q, caps };
};

/** Re-read when the server says the state changes next (a schedule starts or ends). */
export const useRefetchAt = (at: string | null | undefined, refetch: () => unknown) => {
    useEffect(() => {
        if (!at) return;
        const ms = Date.parse(at) - Date.now();
        if (!Number.isFinite(ms)) return;
        const id = setTimeout(() => refetch(), Math.min(Math.max(ms + 1000, 1000), 2 ** 31 - 1));
        return () => clearTimeout(id);
    }, [at, refetch]);
};

export const useMemOverview = (enabled: boolean) => {
    const apps = useQuery({ queryKey: memKeys.apps, queryFn: memApi.listApps, enabled, refetchInterval: MEM_POLL_MS });
    const previews = useQuery({
        queryKey: memKeys.overviewPreviews,
        queryFn: async () => Object.fromEntries(await Promise.all(MEM_ADMIN_APPS.map(async (a) => [a.key, await memApi.preview(a.key)] as const))),
        enabled,
        refetchInterval: MEM_POLL_MS,
    });
    const summaries = useMemo(() => {
        if (!apps.data || !previews.data) return [];
        return MEM_ADMIN_APPS.flatMap((a) => {
            const c = apps.data.find((x) => x.appKey === a.key);
            const p = previews.data[a.key];
            return c && p ? [memAppSummary(c, p)] : [];
        });
    }, [apps.data, previews.data]);
    const nextAt = summaries.map((s) => s.nextTransitionAt).filter(Boolean).sort()[0] ?? null;
    useRefetchAt(nextAt, previews.refetch);
    return { apps, previews, summaries };
};

export const useMemApp = (appKey: AppExperienceKey, enabled = true) => {
    const config = useQuery({ queryKey: memKeys.app(appKey), queryFn: () => memApi.getApp(appKey), enabled, refetchInterval: MEM_POLL_MS });
    const preview = useQuery({ queryKey: memKeys.preview(appKey), queryFn: () => memApi.preview(appKey), enabled, refetchInterval: MEM_POLL_MS });
    const summary = config.data && preview.data ? memAppSummary(config.data, preview.data) : null;
    useRefetchAt(summary?.nextTransitionAt, preview.refetch);
    return { config, preview, summary };
};

export const memErrorText = (err: unknown): string => {
    const { code } = memAdminError(err);
    const { key, field } = memErrorKey(code, (k) => i18n.exists(k));
    if (key) return i18n.t(key, field ? { field: i18n.t(field) } : undefined);
    return i18n.t("common.error");
};

/** After a failed write: a conflict re-reads the app; a permission problem re-reads permissions. */
export const handleMemWriteError = (err: unknown, qc: QueryClient): string => {
    if (isMemConfigConflict(err)) {
        qc.invalidateQueries({ queryKey: [R] });
        return i18n.t("mem.conflict");
    }
    if (isMemPermissionProblem(err)) {
        qc.invalidateQueries({ queryKey: [MemAdminQueryKeys.permissions] });
        return `${memErrorText(err)} ${i18n.t("mem.permission_hint")}`;
    }
    return memErrorText(err);
};

export const appLabel = (key: string) =>
    MEM_ADMIN_APPS.find((a) => a.key === key)?.[i18n.language.startsWith("ar") ? "nameAr" : "nameEn"] ?? key;

export const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(i18n.language) : "—");
