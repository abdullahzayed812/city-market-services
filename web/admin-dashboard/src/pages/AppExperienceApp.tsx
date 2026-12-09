import React, { useEffect, useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2 } from "lucide-react";
import {
    AppExperienceRuleMode,
    AppExperienceRuleStatus,
    ClientPlatform,
    MemAdminQueryKeys,
    isMemAdminAppKey,
    memAdminApp,
    memLocalInputToIso,
    memRuleActions,
    memRuleWindow,
    type AppExperienceKey,
    type MemAdminPreviewQuery,
    type MemAdminRuleView,
} from "@city-market/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/hooks/use-toast";
import { appLabel, fmt, handleMemWriteError, memApi, memErrorText, memKeys, useMemApp, useMemPermissions } from "@/features/app-experience/mem";
import { AuditList, ModeBadge, NoAccess, Notice, PreviewResult, Row, StateRows } from "@/features/app-experience/MemBits";
import { BaselineForm, ConfirmDialog, EmergencyDialog, RuleDialog } from "@/features/app-experience/MemDialogs";

type Kind = "ALL" | "MODES" | "ANNOUNCEMENT";

/** The current time, re-read every 30 s (labels such as "ended" follow the clock). */
const useNow = () => {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 30_000);
        return () => clearInterval(id);
    }, []);
    return now;
};
type Status = "ALL" | AppExperienceRuleStatus;
const selectClass = "flex h-9 rounded-md border border-input bg-background px-2 text-sm";

const AppExperienceApp: React.FC = () => {
    const { appKey: raw } = useParams();
    if (!isMemAdminAppKey(raw)) return <Navigate to="/app-experience" replace />;
    return <AppDetails appKey={raw} />;
};

const AppDetails: React.FC<{ appKey: AppExperienceKey }> = ({ appKey }) => {
    const { t, i18n } = useTranslation();
    const ar = i18n.language.startsWith("ar");
    const perms = useMemPermissions();
    const { caps } = perms;
    const { config, preview, summary } = useMemApp(appKey, caps.canRead);
    const [status, setStatus] = useState<Status>("ALL");
    const [kind, setKind] = useState<Kind>("ALL");
    const rules = useQuery({
        queryKey: memKeys.rules(appKey, status === "ALL" ? null : status),
        queryFn: () => memApi.listRules(appKey, { status: status === "ALL" ? null : status, limit: 200 }),
        enabled: caps.canRead,
    });
    const [emergencyOpen, setEmergencyOpen] = useState(false);
    const [ruleDialog, setRuleDialog] = useState<{ rule?: MemAdminRuleView; mode?: AppExperienceRuleMode } | null>(null);
    const [previewRuleId, setPreviewRuleId] = useState<string | null>(null);
    const [tab, setTab] = useState("state");

    if (perms.isLoading)
        return (
            <div className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> {t("mem.loading")}
            </div>
        );
    if (perms.error) return <Notice tone="error" text={memErrorText(perms.error)} />;
    if (!caps.canRead) return <NoAccess />;

    const c = config.data;
    const titleOf = (id: string | null | undefined) => {
        const r = rules.data?.rules.find((x) => x.id === id);
        return r ? (ar ? r.titleAr : r.titleEn) : null;
    };
    const list = (rules.data?.rules ?? []).filter((r) =>
        kind === "ALL" ? true : kind === "ANNOUNCEMENT" ? r.mode === AppExperienceRuleMode.ANNOUNCEMENT : r.mode !== AppExperienceRuleMode.ANNOUNCEMENT,
    );

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                    <Button variant="ghost" size="icon" asChild>
                        <Link to="/app-experience" aria-label={t("mem.overview")}>
                            <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
                        </Link>
                    </Button>
                    <div>
                        <h1 className="text-2xl font-bold">{appLabel(appKey)}</h1>
                        <p className="text-muted-foreground">{ar ? memAdminApp(appKey)?.descriptionAr : memAdminApp(appKey)?.descriptionEn}</p>
                    </div>
                </div>
                {summary ? <ModeBadge mode={summary.mode} emergency={summary.source === "EMERGENCY"} /> : null}
            </div>

            {config.isLoading || preview.isLoading ? (
                <div className="flex items-center gap-2 text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" /> {t("mem.loading")}
                </div>
            ) : config.error || preview.error ? (
                <Notice tone="error" text={memErrorText(config.error ?? preview.error)} />
            ) : c && summary ? (
                <Tabs value={tab} onValueChange={setTab}>
                    <TabsList className="flex-wrap h-auto">
                        <TabsTrigger value="state">{t("mem.state.title")}</TabsTrigger>
                        <TabsTrigger value="rules">{t("mem.rules.title")}</TabsTrigger>
                        <TabsTrigger value="force">{t("mem.force_update.title")}</TabsTrigger>
                        <TabsTrigger value="preview">{t("mem.preview.title")}</TabsTrigger>
                        <TabsTrigger value="history">{t("mem.history.title")}</TabsTrigger>
                    </TabsList>

                    <TabsContent value="state" className="grid gap-4 lg:grid-cols-2">
                        <Card>
                            <CardHeader>
                                <CardTitle>{t("mem.state.title")}</CardTitle>
                            </CardHeader>
                            <CardContent className="space-y-2">
                                <StateRows s={summary} ruleTitle={titleOf(summary.ruleId)} announcementTitle={titleOf(summary.announcementRuleId)} />
                                <p className="text-xs text-muted-foreground">{t("mem.state.computed_by_server")}</p>
                            </CardContent>
                        </Card>
                        <Card className={c.emergency.active ? "border-red-400" : undefined}>
                            <CardHeader className="flex flex-row items-center justify-between space-y-0">
                                <CardTitle>{t("mem.emergency.title")}</CardTitle>
                                <Badge variant={c.emergency.active ? "destructive" : "secondary"}>
                                    {c.emergency.active ? t("mem.emergency.active") : t("mem.emergency.inactive")}
                                </Badge>
                            </CardHeader>
                            <CardContent className="space-y-3">
                                <p className="text-sm text-muted-foreground">{t("mem.emergency.explain")}</p>
                                {c.emergency.active ? (
                                    <div className="divide-y">
                                        <Row label={t("mem.emergency.mode")}>{t(`mem.modes.${c.emergency.mode}`)}</Row>
                                        <Row label={t("mem.state.block_new_work")}>{c.emergency.blockNewWork ? t("mem.state.blocked") : t("mem.state.allowed")}</Row>
                                        {c.emergency.reason ? <Row label={t("mem.history.reason")}>{c.emergency.reason}</Row> : null}
                                        <Row label={t("mem.emergency.set_by")}>{c.emergency.setBy ?? "—"}</Row>
                                        <Row label={t("mem.emergency.set_at")}>{fmt(c.emergency.setAt)}</Row>
                                    </div>
                                ) : null}
                                {caps.canEmergency ? (
                                    <Button variant={c.emergency.active ? "outline" : "destructive"} onClick={() => setEmergencyOpen(true)} data-testid="mem-emergency-open">
                                        {c.emergency.active ? t("mem.emergency.deactivate") : t("mem.emergency.activate")}
                                    </Button>
                                ) : (
                                    <p className="text-sm text-muted-foreground">{t("mem.read_only_emergency")}</p>
                                )}
                            </CardContent>
                        </Card>
                    </TabsContent>

                    <TabsContent value="rules" className="space-y-4">
                        <div className="flex flex-wrap items-end justify-between gap-3">
                            <div className="flex flex-wrap gap-3">
                                <label className="space-y-1 text-sm">
                                    <span className="block text-muted-foreground">{t("mem.rules.filter_kind")}</span>
                                    <select className={selectClass} value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label={t("mem.rules.filter_kind")}>
                                        <option value="ALL">{t("mem.rules.all_kinds")}</option>
                                        <option value="MODES">{t("mem.rules.modes_title")}</option>
                                        <option value="ANNOUNCEMENT">{t("mem.rules.announcements")}</option>
                                    </select>
                                </label>
                                <label className="space-y-1 text-sm">
                                    <span className="block text-muted-foreground">{t("mem.rules.filter_status")}</span>
                                    <select className={selectClass} value={status} onChange={(e) => setStatus(e.target.value as Status)} aria-label={t("mem.rules.filter_status")}>
                                        {(["ALL", "DRAFT", "SCHEDULED", "CANCELLED"] as const).map((s) => (
                                            <option key={s} value={s}>
                                                {t(`mem.statuses.${s}`)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </div>
                            {caps.canControl ? (
                                <div className="flex flex-wrap gap-2">
                                    <Button size="sm" variant="secondary" onClick={() => setRuleDialog({ mode: AppExperienceRuleMode.MAINTENANCE })}>
                                        {t("mem.rules.new_maintenance")}
                                    </Button>
                                    <Button size="sm" variant="secondary" onClick={() => setRuleDialog({ mode: AppExperienceRuleMode.COMING_SOON })}>
                                        {t("mem.rules.new_coming_soon")}
                                    </Button>
                                    <Button size="sm" variant="secondary" onClick={() => setRuleDialog({ mode: AppExperienceRuleMode.ANNOUNCEMENT })}>
                                        {t("mem.rules.new_announcement")}
                                    </Button>
                                </div>
                            ) : (
                                <p className="text-sm text-muted-foreground">{t("mem.read_only_control")}</p>
                            )}
                        </div>
                        {rules.isLoading ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                        ) : rules.error ? (
                            <Notice tone="error" text={memErrorText(rules.error)} />
                        ) : !list.length ? (
                            <p className="text-sm text-muted-foreground">{t("mem.rules.empty")}</p>
                        ) : (
                            <div className="space-y-3">
                                {list.map((r) => (
                                    <RuleCard
                                        key={r.id}
                                        rule={r}
                                        appKey={appKey}
                                        configVersion={c.configVersion}
                                        active={summary.ruleId === r.id || summary.announcementRuleId === r.id}
                                        caps={caps}
                                        onEdit={() => setRuleDialog({ rule: r })}
                                        onPreview={() => {
                                            setPreviewRuleId(r.id);
                                            setTab("preview");
                                        }}
                                    />
                                ))}
                            </div>
                        )}
                        <p className="text-xs text-muted-foreground">{t("mem.rules.no_delete")}</p>
                    </TabsContent>

                    <TabsContent value="force">
                        <Card>
                            <CardContent className="pt-6">
                                <BaselineForm config={c} canEdit={caps.canControl} />
                            </CardContent>
                        </Card>
                    </TabsContent>

                    <TabsContent value="preview">
                        <PreviewPanel appKey={appKey} ruleId={previewRuleId} onClearRule={() => setPreviewRuleId(null)} />
                    </TabsContent>

                    <TabsContent value="history">
                        <HistoryPanel appKey={appKey} />
                    </TabsContent>
                </Tabs>
            ) : null}

            {/* Mounted only while open: every opening starts from a clean form */}
            {c && caps.canEmergency && emergencyOpen ? <EmergencyDialog open onClose={() => setEmergencyOpen(false)} config={c} /> : null}
            {c && caps.canControl && ruleDialog ? (
                <RuleDialog
                    open
                    onClose={() => setRuleDialog(null)}
                    appKey={appKey}
                    configVersion={c.configVersion}
                    rule={ruleDialog?.rule ?? null}
                    mode={ruleDialog?.mode}
                />
            ) : null}
        </div>
    );
};

// ---------------------------------------------------------------------------

const RuleCard: React.FC<{
    rule: MemAdminRuleView;
    appKey: AppExperienceKey;
    configVersion: number;
    active: boolean;
    caps: ReturnType<typeof useMemPermissions>["caps"];
    onEdit: () => void;
    onPreview: () => void;
}> = ({ rule: r, appKey, configVersion, active, caps, onEdit, onPreview }) => {
    const { t, i18n } = useTranslation();
    const ar = i18n.language.startsWith("ar");
    const qc = useQueryClient();
    const [confirm, setConfirm] = useState<"schedule" | "cancel" | null>(null);
    const [reason, setReason] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [showAudit, setShowAudit] = useState(false);
    const audit = useQuery({ queryKey: memKeys.ruleAudit(appKey, r.id), queryFn: () => memApi.ruleAudit(appKey, r.id, 100), enabled: showAudit });
    const now = useNow();
    const actions = memRuleActions(r, now, caps);
    const window = memRuleWindow(r, now);
    const app = appLabel(appKey);

    const act = useMutation({
        mutationFn: (what: "schedule" | "cancel") =>
            what === "schedule" ? memApi.scheduleRule(appKey, r.id, configVersion, reason) : memApi.cancelRule(appKey, r.id, configVersion, reason),
        onSuccess: (res, what) => {
            qc.invalidateQueries({ queryKey: [MemAdminQueryKeys.root] });
            toast({ title: t(what === "schedule" ? "mem.rules.scheduled" : "mem.rules.cancelled"), description: res.cacheInvalidated ? undefined : t("mem.cache_lag") });
            setConfirm(null);
            setReason("");
        },
        onError: (err) => {
            setConfirm(null);
            setError(handleMemWriteError(err, qc));
        },
    });

    return (
        <Card data-testid={`mem-rule-${r.id}`} className={active ? "border-primary" : undefined}>
            <CardContent className="space-y-2 pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                        <ModeBadge mode={r.mode} />
                        <span className="font-medium">{ar ? r.titleAr : r.titleEn}</span>
                        {active ? <Badge>{t("mem.state.active_rule")}</Badge> : null}
                    </div>
                    <span className="text-sm text-muted-foreground">
                        {t(`mem.statuses.${r.status}`)}
                        {r.status === AppExperienceRuleStatus.SCHEDULED ? ` · ${t(`mem.windows.${window}`)}` : ""}
                    </span>
                </div>
                <p className="text-sm text-muted-foreground">{ar ? r.bodyAr : r.bodyEn}</p>
                <p className="text-xs text-muted-foreground">
                    {fmt(r.startsAt)} → {r.endsAt ? fmt(r.endsAt) : t("mem.state.open_ended")} · {t("mem.fields.priority")} {r.priority}
                    {r.mode === AppExperienceRuleMode.ANNOUNCEMENT
                        ? r.dismissible
                            ? ` · ${t("mem.fields.dismissible")}`
                            : ""
                        : r.blockNewWork
                          ? ` · ${t("mem.fields.block_new_work")}`
                          : ""}
                </p>
                {error ? (
                    <p role="alert" className="text-sm text-red-600" data-testid="mem-error">
                        {error}
                    </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                    {actions.edit ? (
                        <Button size="sm" variant="outline" onClick={onEdit}>
                            {t("mem.rules.edit")}
                        </Button>
                    ) : null}
                    {actions.schedule ? (
                        <Button size="sm" onClick={() => setConfirm("schedule")} data-testid={`mem-rule-schedule-${r.id}`}>
                            {t("mem.rules.schedule_now")}
                        </Button>
                    ) : null}
                    {actions.cancel ? (
                        <Button size="sm" variant="destructive" onClick={() => setConfirm("cancel")} data-testid={`mem-rule-cancel-${r.id}`}>
                            {t("mem.rules.cancel")}
                        </Button>
                    ) : null}
                    {actions.preview ? (
                        <Button size="sm" variant="ghost" onClick={onPreview}>
                            {t("mem.rules.preview")}
                        </Button>
                    ) : null}
                    <Button size="sm" variant="ghost" onClick={() => setShowAudit((s) => !s)}>
                        {t("mem.rules.history")}
                    </Button>
                </div>
                {r.status === AppExperienceRuleStatus.CANCELLED ? (
                    <p className="text-xs text-muted-foreground">{t("mem.rules.cancelled_readonly")}</p>
                ) : r.status === AppExperienceRuleStatus.SCHEDULED && window === "ended" ? (
                    <p className="text-xs text-muted-foreground">{t("mem.rules.ended_readonly")}</p>
                ) : null}
                {showAudit ? (
                    audit.isLoading ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                    ) : audit.error ? (
                        <Notice tone="error" text={memErrorText(audit.error)} />
                    ) : audit.data?.length ? (
                        <AuditList entries={audit.data} />
                    ) : (
                        <p className="text-sm text-muted-foreground">{t("mem.history.empty")}</p>
                    )
                ) : null}
            </CardContent>
            <ConfirmDialog
                open={!!confirm}
                title={t(confirm === "cancel" ? "mem.rules.confirm_cancel_title" : "mem.rules.confirm_schedule_title")}
                body={`${t(confirm === "cancel" ? "mem.rules.confirm_cancel_body" : "mem.rules.confirm_schedule_body", { app })}${confirm === "cancel" ? ` ${t("mem.rules.cancel_hint")}` : ""}`}
                confirmLabel={t(confirm === "cancel" ? "mem.rules.cancel" : "mem.rules.schedule")}
                destructive={confirm === "cancel"}
                busy={act.isPending}
                onConfirm={() => confirm && act.mutate(confirm)}
                onClose={() => setConfirm(null)}
            >
                <div className="space-y-1">
                    <Label htmlFor={`mem-reason-${r.id}`}>{t("mem.fields.reason")}</Label>
                    <Input id={`mem-reason-${r.id}`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                </div>
            </ConfirmDialog>
        </Card>
    );
};

// ---------------------------------------------------------------------------

const PreviewPanel: React.FC<{ appKey: AppExperienceKey; ruleId: string | null; onClearRule: () => void }> = ({ appKey, ruleId, onClearRule }) => {
    const { t } = useTranslation();
    const [platform, setPlatform] = useState("");
    const [version, setVersion] = useState("");
    const [at, setAt] = useState("");
    const [atError, setAtError] = useState<string | null>(null);
    const [query, setQuery] = useState<MemAdminPreviewQuery>({});
    const effective: MemAdminPreviewQuery = { ...query, includeRuleIds: ruleId ? [ruleId] : [] };
    const preview = useQuery({ queryKey: memKeys.preview(appKey, effective), queryFn: () => memApi.preview(appKey, effective) });
    const platforms = memAdminApp(appKey)?.platforms ?? [];

    const run = () => {
        const iso = at ? memLocalInputToIso(at) : null;
        if (at && !iso) return setAtError(t("mem.rules.invalid_date"));
        setAtError(null);
        setQuery({ platform: (platform || null) as ClientPlatform | null, version: version.trim() || null, at: iso });
    };

    return (
        <Card>
            <CardHeader>
                <CardTitle>{t("mem.preview.title")}</CardTitle>
                <p className="text-sm text-muted-foreground">{t("mem.preview.explain")}</p>
            </CardHeader>
            <CardContent className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-4">
                    <div className="space-y-1">
                        <Label htmlFor="mem-pv-platform">{t("mem.fields.platform")}</Label>
                        <select id="mem-pv-platform" className={`${selectClass} w-full`} value={platform} onChange={(e) => setPlatform(e.target.value)}>
                            <option value="">{t("mem.preview.any_platform")}</option>
                            {platforms.map((p) => (
                                <option key={p} value={p}>
                                    {p === "ios" ? "iOS" : p === "android" ? "Android" : "Web"}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="mem-pv-version">{t("mem.fields.version")}</Label>
                        <Input id="mem-pv-version" dir="ltr" placeholder="1.0" value={version} onChange={(e) => setVersion(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="mem-pv-at">{t("mem.fields.at")}</Label>
                        <Input id="mem-pv-at" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
                        {atError ? <p className="text-xs text-red-600">{atError}</p> : null}
                    </div>
                    <div className="flex items-end">
                        <Button onClick={run} disabled={preview.isFetching} data-testid="mem-preview-run">
                            {t("mem.preview.run")}
                        </Button>
                    </div>
                </div>
                {ruleId ? (
                    <div className="flex items-center gap-2 text-sm">
                        <Badge variant="outline">
                            {t("mem.preview.include_rule")}: {ruleId}
                        </Badge>
                        <Button size="sm" variant="ghost" onClick={onClearRule}>
                            ✕
                        </Button>
                    </div>
                ) : null}
                {preview.isLoading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                ) : preview.error ? (
                    <Notice tone="error" text={memErrorText(preview.error)} />
                ) : preview.data ? (
                    <PreviewResult preview={preview.data} />
                ) : null}
            </CardContent>
        </Card>
    );
};

const HistoryPanel: React.FC<{ appKey: AppExperienceKey }> = ({ appKey }) => {
    const { t } = useTranslation();
    const history = useQuery({ queryKey: memKeys.history(appKey), queryFn: () => memApi.history(appKey, 200) });
    return (
        <Card>
            <CardHeader>
                <CardTitle>{t("mem.history.title")}</CardTitle>
                <p className="text-sm text-muted-foreground">{t("mem.history.readonly")}</p>
            </CardHeader>
            <CardContent>
                {history.isLoading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                ) : history.error ? (
                    <Notice tone="error" text={memErrorText(history.error)} />
                ) : history.data?.length ? (
                    <AuditList entries={history.data} />
                ) : (
                    <p className="text-sm text-muted-foreground">{t("mem.history.empty")}</p>
                )}
            </CardContent>
        </Card>
    );
};

export default AppExperienceApp;
