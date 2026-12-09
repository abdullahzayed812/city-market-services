import React from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useSocket } from "@/contexts/SocketContext";
import { appLabel, fmt, memErrorText, useMemOverview, useMemPermissions } from "@/features/app-experience/mem";
import { ModeBadge, NoAccess, Notice, Row } from "@/features/app-experience/MemBits";

// MEM overview: every public app's effective state, as marketing-service resolves it now.
const AppExperience: React.FC = () => {
    const { t } = useTranslation();
    const { isConnected } = useSocket();
    const perms = useMemPermissions();
    const { apps, previews, summaries } = useMemOverview(perms.caps.canRead);
    const loading = perms.isLoading || (perms.caps.canRead && (apps.isLoading || previews.isLoading));
    const error = perms.error ?? apps.error ?? previews.error;

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-bold">{t("mem.title")}</h1>
                    <p className="text-muted-foreground">{t("mem.subtitle")}</p>
                </div>
                <div className="flex items-center gap-3 text-sm text-muted-foreground">
                    <span>{isConnected ? t("mem.live") : t("mem.polling")}</span>
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                            perms.refetch();
                            apps.refetch();
                            previews.refetch();
                        }}
                    >
                        <RefreshCw className="h-4 w-4" /> {t("mem.refresh")}
                    </Button>
                </div>
            </div>

            {loading ? (
                <div className="flex items-center gap-2 text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" /> {t("mem.loading")}
                </div>
            ) : error ? (
                <Notice tone="error" text={memErrorText(error)} />
            ) : !perms.caps.canRead ? (
                <NoAccess />
            ) : (
                <>
                    <Notice text={t("mem.admin_never_gated")} />
                    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                        {summaries.map((s) => (
                            <Link key={s.appKey} to={`/app-experience/${s.appKey}`} data-testid={`mem-app-${s.appKey}`} className="block">
                                <Card className="h-full transition-shadow hover:shadow-md">
                                    <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
                                        <CardTitle className="text-lg">{appLabel(s.appKey)}</CardTitle>
                                        <ModeBadge mode={s.mode} emergency={s.source === "EMERGENCY"} />
                                    </CardHeader>
                                    <CardContent className="divide-y">
                                        <Row label={t("mem.state.source")}>{t(`mem.sources.${s.source}`, s.source)}</Row>
                                        <Row label={t("mem.state.block_new_work")}>{s.blockNewWork ? t("mem.state.blocked") : t("mem.state.allowed")}</Row>
                                        <Row label={t("mem.state.active_rule")}>{s.ruleId ? t(`mem.modes.${s.mode}`) : t("mem.state.none")}</Row>
                                        <Row label={t("mem.state.announcement")}>{s.announcementRuleId ? t("mem.modes.ANNOUNCEMENT") : t("mem.state.none")}</Row>
                                        <Row label={t("mem.state.next_transition")}>{s.nextTransitionAt ? fmt(s.nextTransitionAt) : t("mem.state.none")}</Row>
                                        <Row label={t("mem.state.config_version")}>{s.configVersion}</Row>
                                        <Row label={t("mem.state.last_update")}>{fmt(s.updatedAt)}</Row>
                                    </CardContent>
                                </Card>
                            </Link>
                        ))}
                    </div>
                </>
            )}
        </div>
    );
};

export default AppExperience;
