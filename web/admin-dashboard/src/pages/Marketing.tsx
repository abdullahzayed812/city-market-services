import React from "react";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSocket } from "@/contexts/SocketContext";
import { NoAccess, Notice } from "@/features/app-experience/MemBits";
import { mktErrorText, useMktPermissions } from "@/features/marketing/mkt";
import { Loading } from "@/features/marketing/MktBits";
import { OffersTab } from "@/features/marketing/OffersTab";
import { CampaignsTab } from "@/features/marketing/CampaignsTab";
import { AdsTab } from "@/features/marketing/AdsTab";
import { HomeTab } from "@/features/marketing/HomeTab";

// Marketing platform admin. Tabs follow the admin's permissions: MARKETING_APPROVE reviews
// offers; MARKETING_MANAGE runs campaigns, ads, placements and the Customer homepage.
const TABS = ["offers", "campaigns", "ads", "home"] as const;

const Marketing: React.FC = () => {
    const { t } = useTranslation();
    const { isConnected } = useSocket();
    const perms = useMktPermissions();
    const [params, setParams] = useSearchParams();
    const { canRead, canManage, canApprove } = perms.caps;
    const allowed = TABS.filter((x) => (x === "offers" || x === "campaigns" ? canRead : canManage));
    const requested = params.get("tab") as (typeof TABS)[number] | null;
    const tab = requested && allowed.includes(requested) ? requested : allowed[0];

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-bold">{t("mkt.title")}</h1>
                    <p className="text-muted-foreground">{t("mkt.subtitle")}</p>
                </div>
                <span className="text-sm text-muted-foreground">{isConnected ? t("mem.live") : t("mem.polling")}</span>
            </div>
            {perms.isLoading ? (
                <Loading />
            ) : perms.error ? (
                <Notice tone="error" text={mktErrorText(perms.error)} />
            ) : !canRead ? (
                <NoAccess />
            ) : (
                <Tabs
                    value={tab}
                    onValueChange={(v) => {
                        const next = new URLSearchParams();
                        next.set("tab", v);
                        setParams(next, { replace: true });
                    }}
                >
                    <TabsList>
                        {allowed.map((x) => (
                            <TabsTrigger key={x} value={x} data-testid={`mkt-tab-${x}`}>
                                {t(`mkt.tabs.${x}`)}
                            </TabsTrigger>
                        ))}
                    </TabsList>
                    <TabsContent value="offers" className="pt-4">
                        {tab === "offers" ? <OffersTab canApprove={canApprove} /> : null}
                    </TabsContent>
                    <TabsContent value="campaigns" className="pt-4">
                        {tab === "campaigns" ? <CampaignsTab canManage={canManage} /> : null}
                    </TabsContent>
                    {canManage ? (
                        <>
                            <TabsContent value="ads" className="pt-4">
                                {tab === "ads" ? <AdsTab /> : null}
                            </TabsContent>
                            <TabsContent value="home" className="pt-4">
                                {tab === "home" ? <HomeTab /> : null}
                            </TabsContent>
                        </>
                    ) : null}
                </Tabs>
            )}
        </div>
    );
};

export default Marketing;
