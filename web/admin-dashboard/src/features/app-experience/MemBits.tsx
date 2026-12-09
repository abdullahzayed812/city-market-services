import React from "react";
import { useTranslation } from "react-i18next";
import { ShieldAlert } from "lucide-react";
import type { MemAdminAuditEntry, MemAdminPreview, MemAppSummary } from "@city-market/shared";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { fmt } from "./mem";

const MODE_CLASS: Record<string, string> = {
    NORMAL: "bg-green-100 text-green-800 border-green-200",
    MAINTENANCE: "bg-amber-100 text-amber-900 border-amber-200",
    COMING_SOON: "bg-blue-100 text-blue-800 border-blue-200",
    ANNOUNCEMENT: "bg-sky-100 text-sky-800 border-sky-200",
    FORCE_UPDATE: "bg-red-100 text-red-800 border-red-200",
};

export const ModeBadge: React.FC<{ mode: string; emergency?: boolean }> = ({ mode, emergency }) => {
    const { t } = useTranslation();
    return (
        <Badge variant="outline" className={cn(emergency ? "bg-red-600 text-white border-red-700" : MODE_CLASS[mode])}>
            {emergency ? `${t("mem.modes.EMERGENCY")} · ` : ""}
            {t(`mem.modes.${mode}`, mode)}
        </Badge>
    );
};

export const Notice: React.FC<{ text: string; title?: string; tone?: "info" | "warning" | "error" }> = ({ text, title, tone = "info" }) => (
    <div
        role={tone === "info" ? undefined : "alert"}
        className={cn(
            "rounded-md border p-3 text-sm space-y-1",
            tone === "error" ? "border-red-300 bg-red-50 text-red-800" : tone === "warning" ? "border-amber-300 bg-amber-50 text-amber-900" : "border-blue-200 bg-blue-50 text-blue-900",
        )}
    >
        {title ? <p className="font-semibold">{title}</p> : null}
        <p>{text}</p>
    </div>
);

export const NoAccess: React.FC = () => {
    const { t } = useTranslation();
    return (
        <Card>
            <CardContent className="flex gap-3 p-6">
                <ShieldAlert className="h-6 w-6 shrink-0 text-amber-600" />
                <div className="space-y-1">
                    <p className="font-semibold">{t("mem.no_access_title")}</p>
                    <p className="text-sm text-muted-foreground">{t("mem.no_access_body")}</p>
                </div>
            </CardContent>
        </Card>
    );
};

export const Row: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
    <div className="flex items-start justify-between gap-4 py-1 text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className="text-end font-medium break-all">{children}</span>
    </div>
);

/** The effective state exactly as the server computed it. */
export const StateRows: React.FC<{ s: MemAppSummary; ruleTitle?: string | null; announcementTitle?: string | null }> = ({ s, ruleTitle, announcementTitle }) => {
    const { t } = useTranslation();
    return (
        <div className="divide-y">
            <Row label={t("mem.state.mode")}>
                <ModeBadge mode={s.mode} emergency={s.source === "EMERGENCY"} />
            </Row>
            <Row label={t("mem.state.source")}>{t(`mem.sources.${s.source}`, s.source)}</Row>
            <Row label={t("mem.state.block_new_work")}>{s.blockNewWork ? t("mem.state.blocked") : t("mem.state.allowed")}</Row>
            {s.mode !== "NORMAL" ? <Row label={t("mem.state.active_work")}>{s.allowActiveWork ? t("mem.state.allowed") : t("mem.state.blocked")}</Row> : null}
            <Row label={t("mem.state.active_rule")}>{s.ruleId ? ruleTitle ?? s.ruleId : t("mem.state.none")}</Row>
            {s.ruleId ? <Row label={t("mem.state.ends_at")}>{s.endsAt ? fmt(s.endsAt) : t("mem.state.open_ended")}</Row> : null}
            <Row label={t("mem.state.announcement")}>{s.announcementRuleId ? announcementTitle ?? s.announcementRuleId : t("mem.state.none")}</Row>
            <Row label={t("mem.state.next_transition")}>{s.nextTransitionAt ? fmt(s.nextTransitionAt) : t("mem.state.none")}</Row>
            <Row label={t("mem.state.config_version")}>{s.configVersion}</Row>
            <Row label={t("mem.state.last_update")}>{fmt(s.updatedAt)}</Row>
            {s.updatedBy ? <Row label={t("mem.state.updated_by")}>{s.updatedBy}</Row> : null}
        </div>
    );
};

export const PreviewResult: React.FC<{ preview: MemAdminPreview }> = ({ preview }) => {
    const { t, i18n } = useTranslation();
    const ar = i18n.language.startsWith("ar");
    const r = preview.response;
    const e = r.effective;
    const lines = [
        e.blocking ? t("mem.preview.impact_blocked", { mode: t(`mem.modes.${e.mode}`) }) : t("mem.preview.impact_normal"),
        e.blockNewWork ? t("mem.preview.impact_new_work_blocked") : null,
        r.announcement ? t("mem.preview.impact_announcement", { title: ar ? r.announcement.content.titleAr : r.announcement.content.titleEn }) : null,
    ].filter(Boolean) as string[];
    return (
        <div className="space-y-2" data-testid="mem-preview-result">
            <Row label={t("mem.fields.at")}>{fmt(preview.at)}</Row>
            <Row label={t("mem.state.mode")}>
                <ModeBadge mode={e.mode} emergency={e.source === "EMERGENCY"} />
            </Row>
            <Row label={t("mem.state.source")}>{t(`mem.sources.${e.source}`, e.source)}</Row>
            {e.forceUpdate ? <Row label={t("mem.preview.force_update")}>≥ {e.forceUpdate.minVersion}</Row> : null}
            <ul className="list-disc ps-5 text-sm text-muted-foreground">
                {lines.map((l) => (
                    <li key={l}>{l}</li>
                ))}
            </ul>
            {r.upcoming.length ? (
                <div className="text-sm">
                    <p className="font-medium">{t("mem.preview.upcoming")}</p>
                    {r.upcoming.map((u) => (
                        <p key={u.ruleId} className="text-muted-foreground">
                            {t(`mem.modes.${u.mode}`)} · {fmt(u.startsAt)}
                            {u.endsAt ? ` → ${fmt(u.endsAt)}` : ""}
                        </p>
                    ))}
                </div>
            ) : null}
            {preview.includedRuleIds.length ? <Row label={t("mem.preview.included")}>{preview.includedRuleIds.join(", ")}</Row> : null}
        </div>
    );
};

const show = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** Read-only history (no edit control exists). */
export const AuditList: React.FC<{ entries: MemAdminAuditEntry[] }> = ({ entries }) => {
    const { t } = useTranslation();
    return (
        <ul className="space-y-2">
            {entries.map((e) => {
                const changed = Object.keys({ ...(e.before ?? {}), ...(e.after ?? {}) }).filter(
                    (k) => k !== "configVersion" && JSON.stringify(e.before?.[k]) !== JSON.stringify(e.after?.[k]),
                );
                return (
                    <li key={e.id} className="rounded-md border p-3 text-sm space-y-1">
                        <div className="flex justify-between gap-2">
                            <span className="font-medium">{t(`mem.history.actions.${e.action}`, e.action)}</span>
                            <span className="text-muted-foreground">{fmt(e.createdAt)}</span>
                        </div>
                        <p className="text-muted-foreground">
                            {t("mem.history.actor")}: {e.actorUserId} · {e.entityType === "APP_EXPERIENCE_RULE" ? `${t("mem.history.entity_rule")} ${e.entityId}` : t("mem.history.entity_config")}
                            {e.after && typeof e.after.configVersion === "number" ? ` · v${e.after.configVersion}` : ""}
                        </p>
                        {e.reason ? (
                            <p>
                                {t("mem.history.reason")}: {e.reason}
                            </p>
                        ) : null}
                        {changed.map((k) => (
                            <p key={k} className="font-mono text-xs text-muted-foreground">
                                {k}: {show(e.before?.[k])} → {show(e.after?.[k])}
                            </p>
                        ))}
                    </li>
                );
            })}
        </ul>
    );
};
