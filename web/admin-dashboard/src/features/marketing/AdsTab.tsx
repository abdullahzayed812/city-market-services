import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import {
    AdDestinationType,
    AdSource,
    AdStatus,
    adAdminActions,
    findPlacement,
    type MarketingAd,
    type MarketingAdInput,
    type MarketingPlacement,
} from "@city-market/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { Notice } from "@/features/app-experience/MemBits";
import { fmt, handleMktWriteError, isAr, mktApi, mktErrorText, mktKeys, MKT_POLL_MS, omit, pick, useCategoryOptions, useStoreOptions } from "./mkt";
import { DateTimeInput, ErrorText, Field, Loading, MarketingImageField, selectClass, StatusBadge } from "./MktBits";

// Ads in the fixed placements (shared AD_PLACEMENTS) and each placement's on/off switch and
// item limit. Images are uploaded to R2 for the placement's image purpose; no typed URLs.

export const AdsTab: React.FC = () => {
    const { t } = useTranslation();
    const placements = useQuery({ queryKey: mktKeys.placements, queryFn: mktApi.listPlacements });
    const [placement, setPlacement] = useState<string>("");
    const [status, setStatus] = useState<string>("");
    const [editing, setEditing] = useState<MarketingAd | "new" | null>(null);
    const ads = useQuery({
        queryKey: mktKeys.ads(placement, status),
        queryFn: () => mktApi.listAds({ placementKey: placement || undefined, status: (status || undefined) as AdStatus | undefined, limit: 200 }),
        refetchInterval: MKT_POLL_MS,
    });
    const ids = ads.data?.items.map((a) => a.id) ?? [];
    const stats = useQuery({ queryKey: mktKeys.adStats(ids.join(",")), queryFn: () => mktApi.stats("AD", ids.slice(0, 200)), enabled: ids.length > 0 });

    return (
        <div className="space-y-6">
            <section className="space-y-2">
                <h2 className="text-lg font-semibold">{t("mkt.placements.title")}</h2>
                {placements.isLoading ? (
                    <Loading />
                ) : placements.error ? (
                    <Notice tone="error" text={mktErrorText(placements.error)} />
                ) : (
                    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                        {placements.data!.map((p) => (
                            <PlacementCard key={p.key} p={p} />
                        ))}
                    </div>
                )}
            </section>

            <section className="space-y-3">
                <div className="flex flex-wrap items-end justify-between gap-2">
                    <h2 className="text-lg font-semibold">{t("mkt.ads.title")}</h2>
                    <div className="flex flex-wrap items-center gap-2">
                        <select className={selectClass + " w-56"} value={placement} onChange={(e) => setPlacement(e.target.value)} aria-label={t("mkt.fields.placement")}>
                            <option value="">{t("mkt.ads.all_placements")}</option>
                            {placements.data?.map((p) => (
                                <option key={p.key} value={p.key}>
                                    {isAr() ? p.descriptionAr : p.descriptionEn}
                                </option>
                            ))}
                        </select>
                        <select className={selectClass + " w-40"} value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t("common.status")}>
                            <option value="">{t("common.all")}</option>
                            {Object.values(AdStatus).map((s) => (
                                <option key={s} value={s}>
                                    {t(`mkt.status.${s}`)}
                                </option>
                            ))}
                        </select>
                        <Button onClick={() => setEditing("new")} data-testid="ad-new">
                            <Plus className="h-4 w-4" /> {t("mkt.ads.new")}
                        </Button>
                    </div>
                </div>
                {ads.isLoading ? (
                    <Loading />
                ) : ads.error ? (
                    <Notice tone="error" text={mktErrorText(ads.error)} />
                ) : ads.data!.items.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t("mkt.ads.empty")}</p>
                ) : (
                    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                        {ads.data!.items.map((a) => (
                            <AdCard key={a.id} ad={a} stat={stats.data?.find((s) => s.entityId === a.id)} onEdit={() => setEditing(a)} />
                        ))}
                    </div>
                )}
            </section>
            {editing ? <AdForm ad={editing === "new" ? null : editing} placements={placements.data ?? []} defaultPlacement={placement} onClose={() => setEditing(null)} /> : null}
        </div>
    );
};

const PlacementCard: React.FC<{ p: MarketingPlacement }> = ({ p }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const [max, setMax] = useState(p.maxItems);
    const save = useMutation({
        mutationFn: (patch: { isEnabled?: boolean; maxItems?: number }) => mktApi.updatePlacement(p.key, patch, p.revision),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: mktKeys.root });
            toast({ title: t("mkt.placements.saved") });
        },
        onError: (err) => toast({ title: handleMktWriteError(err, qc), variant: "destructive" }),
    });
    return (
        <Card data-testid={`placement-${p.key}`}>
            <CardContent className="space-y-2 p-4">
                <div className="flex items-start justify-between gap-2">
                    <div>
                        <p className="font-medium">{isAr() ? p.descriptionAr : p.descriptionEn}</p>
                        <p className="font-mono text-xs text-muted-foreground">{p.key}</p>
                    </div>
                    <StatusBadge status={p.isEnabled ? "ACTIVE" : "PAUSED"} />
                </div>
                <p className="text-xs text-muted-foreground">
                    {t(`mkt.apps.${p.app}`)} · {t(`mkt.image.purpose.${p.purpose}`)} · {p.allowMerchant ? t("mkt.placements.merchant_ok") : t("mkt.placements.platform_only")}
                </p>
                <div className="flex items-end gap-2">
                    <Field label={t("mkt.placements.max_items", { limit: p.maxItemsLimit })}>
                        <Input type="number" min={1} max={p.maxItemsLimit} value={max} onChange={(e) => setMax(Number(e.target.value))} className="w-24" />
                    </Field>
                    <Button size="sm" variant="outline" disabled={save.isPending || max === p.maxItems || max < 1 || max > p.maxItemsLimit} onClick={() => save.mutate({ maxItems: max })}>
                        {t("common.save")}
                    </Button>
                    <Button size="sm" variant={p.isEnabled ? "outline" : "default"} disabled={save.isPending} onClick={() => save.mutate({ isEnabled: !p.isEnabled })}>
                        {p.isEnabled ? t("mkt.placements.disable") : t("mkt.placements.enable")}
                    </Button>
                </div>
            </CardContent>
        </Card>
    );
};

const AdCard: React.FC<{ ad: MarketingAd; stat?: { impressions: number; clicks: number; ctr: number }; onEdit: () => void }> = ({ ad: a, stat, onEdit }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const actions = adAdminActions(a);
    const set = useMutation({
        mutationFn: (s: AdStatus.ACTIVE | AdStatus.PAUSED | AdStatus.ARCHIVED) => mktApi.setAdStatus(a.id, s, a.revision),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: mktKeys.root });
            toast({ title: t("mkt.ads.status_changed") });
        },
        onError: (err) => toast({ title: handleMktWriteError(err, qc), variant: "destructive" }),
    });
    return (
        <Card data-testid={`ad-${a.id}`}>
            <CardContent className="space-y-2 p-4">
                {a.imageUrl ? <img src={a.imageUrl} alt="" className="w-full rounded-md border object-cover" style={{ aspectRatio: a.imageWidth && a.imageHeight ? `${a.imageWidth}/${a.imageHeight}` : undefined }} /> : null}
                <div className="flex items-start justify-between gap-2">
                    <div>
                        <p className="font-medium">{pick(a.titleAr, a.titleEn) || t("mkt.ads.untitled")}</p>
                        <p className="font-mono text-xs text-muted-foreground">{a.placementKey}</p>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                        <StatusBadge status={a.status} />
                        {a.status === AdStatus.ACTIVE ? <StatusBadge status={a.displayStatus} /> : null}
                    </div>
                </div>
                <p className="text-xs text-muted-foreground">
                    {fmt(a.startsAt)} → {a.endsAt ? fmt(a.endsAt) : t("mkt.open_ended")} · {t("mkt.fields.priority")} {a.priority}
                    {a.source === AdSource.MERCHANT ? ` · ${t("mkt.ads.sponsored")}` : ""}
                </p>
                <p className="text-xs text-muted-foreground">
                    {t(`mkt.destination.${a.destinationType}`)}
                    {a.destinationRef ? `: ${a.destinationRef}` : ""}
                </p>
                <p className="text-xs" data-testid="ad-stats">
                    {t("mkt.stats.line", { impressions: stat?.impressions ?? 0, clicks: stat?.clicks ?? 0, ctr: stat?.ctr ?? 0 })}
                </p>
                <div className="flex flex-wrap gap-2">
                    {actions.edit ? (
                        <Button size="sm" variant="outline" onClick={onEdit}>
                            {t("common.edit")}
                        </Button>
                    ) : null}
                    {actions.activate ? (
                        <Button size="sm" disabled={set.isPending} onClick={() => set.mutate(AdStatus.ACTIVE)}>
                            {t("mkt.ads.activate")}
                        </Button>
                    ) : null}
                    {actions.pause ? (
                        <Button size="sm" variant="outline" disabled={set.isPending} onClick={() => set.mutate(AdStatus.PAUSED)}>
                            {t("mkt.ads.pause")}
                        </Button>
                    ) : null}
                    {actions.archive ? (
                        <Button size="sm" variant="ghost" disabled={set.isPending} onClick={() => set.mutate(AdStatus.ARCHIVED)}>
                            {t("mkt.ads.archive")}
                        </Button>
                    ) : null}
                </div>
            </CardContent>
        </Card>
    );
};

const emptyAd = (placementKey: string): MarketingAdInput => ({
    source: AdSource.PLATFORM,
    vendorId: null,
    campaignId: null,
    placementKey,
    titleAr: null,
    titleEn: null,
    subtitleAr: null,
    subtitleEn: null,
    imageKey: "",
    imageWidth: null,
    imageHeight: null,
    destinationType: AdDestinationType.NONE,
    destinationRef: null,
    startsAt: new Date().toISOString(),
    endsAt: null,
    priority: 0,
});

const AdForm: React.FC<{ ad: MarketingAd | null; placements: MarketingPlacement[]; defaultPlacement: string; onClose: () => void }> = ({ ad, placements, defaultPlacement, onClose }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const [f, setF] = useState<MarketingAdInput>(() => {
        if (!ad) return emptyAd(defaultPlacement || placements[0]?.key || "CUSTOMER_HOME_HERO");
        return omit(ad, ["id", "status", "displayStatus", "revision", "createdAt", "updatedAt", "imageUrl"]);
    });
    const [imageUrl, setImageUrl] = useState<string | null>(ad?.imageUrl ?? null);
    const [error, setError] = useState<string | null>(null);
    const stores = useStoreOptions();
    const categories = useCategoryOptions();
    const campaigns = useQuery({ queryKey: mktKeys.campaigns("lookup"), queryFn: () => mktApi.listCampaigns({ limit: 200 }) });
    const def = findPlacement(f.placementKey);
    const set = <K extends keyof MarketingAdInput>(k: K, v: MarketingAdInput[K]) => setF((x) => ({ ...x, [k]: v }));
    const save = useMutation({
        mutationFn: () => (ad ? mktApi.updateAd(ad.id, f, ad.revision) : mktApi.createAd(f)),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: mktKeys.root });
            toast({ title: t(ad ? "mkt.ads.saved" : "mkt.ads.created") });
            onClose();
        },
        onError: (err) => setError(handleMktWriteError(err, qc)),
    });
    const refInput = () => {
        switch (f.destinationType) {
            case AdDestinationType.URL:
                return <Input type="url" placeholder="https://" value={f.destinationRef ?? ""} onChange={(e) => set("destinationRef", e.target.value || null)} />;
            case AdDestinationType.CAMPAIGN:
                return (
                    <select className={selectClass} value={f.destinationRef ?? ""} onChange={(e) => set("destinationRef", e.target.value || null)}>
                        <option value="">—</option>
                        {campaigns.data?.items.map((c) => (
                            <option key={c.id} value={c.id}>
                                {pick(c.titleAr, c.titleEn)}
                            </option>
                        ))}
                    </select>
                );
            case AdDestinationType.VENDOR:
                return (
                    <select className={selectClass} value={f.destinationRef ?? ""} onChange={(e) => set("destinationRef", e.target.value || null)}>
                        <option value="">—</option>
                        {stores.map((s) => (
                            <option key={s.id} value={s.id}>
                                {s.label}
                            </option>
                        ))}
                    </select>
                );
            case AdDestinationType.CATEGORY:
                return (
                    <select className={selectClass} value={f.destinationRef ?? ""} onChange={(e) => set("destinationRef", e.target.value || null)}>
                        <option value="">—</option>
                        {categories.map((s) => (
                            <option key={s.id} value={s.id}>
                                {s.label}
                            </option>
                        ))}
                    </select>
                );
            case AdDestinationType.PRODUCT:
                return <Input placeholder={t("mkt.ads.product_id")} value={f.destinationRef ?? ""} onChange={(e) => set("destinationRef", e.target.value.trim() || null)} />;
            default:
                return null;
        }
    };
    return (
        <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
            <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>{ad ? t("mkt.ads.edit") : t("mkt.ads.new")}</DialogTitle>
                </DialogHeader>
                <div className="space-y-4">
                    <div className="grid gap-3 md:grid-cols-2">
                        <Field label={t("mkt.fields.placement")}>
                            <select
                                className={selectClass}
                                value={f.placementKey}
                                onChange={(e) => {
                                    // A different placement may need another image shape and allow other destinations
                                    setF((x) => ({ ...x, placementKey: e.target.value, imageKey: "", imageWidth: null, imageHeight: null, destinationType: AdDestinationType.NONE, destinationRef: null }));
                                    setImageUrl(null);
                                }}
                            >
                                {placements.map((p) => (
                                    <option key={p.key} value={p.key}>
                                        {isAr() ? p.descriptionAr : p.descriptionEn}
                                    </option>
                                ))}
                            </select>
                        </Field>
                        <Field label={t("mkt.fields.source")}>
                            <select
                                className={selectClass}
                                value={f.source}
                                onChange={(e) => setF((x) => ({ ...x, source: e.target.value as AdSource, vendorId: e.target.value === AdSource.PLATFORM ? null : x.vendorId }))}
                            >
                                <option value={AdSource.PLATFORM}>{t("mkt.ads.source.PLATFORM")}</option>
                                {def?.allowMerchant ? <option value={AdSource.MERCHANT}>{t("mkt.ads.source.MERCHANT")}</option> : null}
                            </select>
                        </Field>
                    </div>
                    {f.source === AdSource.MERCHANT ? (
                        <Field label={t("mkt.ads.for_store")}>
                            <select className={selectClass} value={f.vendorId ?? ""} onChange={(e) => set("vendorId", e.target.value || null)}>
                                <option value="">—</option>
                                {stores.map((s) => (
                                    <option key={s.id} value={s.id}>
                                        {s.label}
                                    </option>
                                ))}
                            </select>
                        </Field>
                    ) : null}
                    {def ? (
                        <Field label={t("mkt.fields.image")}>
                            <MarketingImageField
                                purpose={def.purpose}
                                imageUrl={imageUrl}
                                onUploaded={(r) => {
                                    setF((x) => ({ ...x, imageKey: r.key, imageWidth: r.width, imageHeight: r.height }));
                                    setImageUrl(r.url);
                                }}
                            />
                        </Field>
                    ) : null}
                    <div className="grid gap-3 md:grid-cols-2">
                        <Field label={`${t("mkt.fields.title")} (عربي)`}>
                            <Input dir="rtl" maxLength={120} value={f.titleAr ?? ""} onChange={(e) => set("titleAr", e.target.value || null)} />
                        </Field>
                        <Field label={`${t("mkt.fields.title")} (English)`}>
                            <Input maxLength={120} value={f.titleEn ?? ""} onChange={(e) => set("titleEn", e.target.value || null)} />
                        </Field>
                        <Field label={`${t("mkt.fields.subtitle")} (عربي)`}>
                            <Input dir="rtl" maxLength={200} value={f.subtitleAr ?? ""} onChange={(e) => set("subtitleAr", e.target.value || null)} />
                        </Field>
                        <Field label={`${t("mkt.fields.subtitle")} (English)`}>
                            <Input maxLength={200} value={f.subtitleEn ?? ""} onChange={(e) => set("subtitleEn", e.target.value || null)} />
                        </Field>
                    </div>
                    <div className="grid gap-3 md:grid-cols-2">
                        <Field label={t("mkt.fields.destination")}>
                            <select className={selectClass} value={f.destinationType} onChange={(e) => setF((x) => ({ ...x, destinationType: e.target.value as AdDestinationType, destinationRef: null }))}>
                                {(def?.destinations ?? [AdDestinationType.NONE]).map((d) => (
                                    <option key={d} value={d}>
                                        {t(`mkt.destination.${d}`)}
                                    </option>
                                ))}
                            </select>
                        </Field>
                        <Field label={t("mkt.fields.destination_ref")}>{refInput()}</Field>
                    </div>
                    <div className="grid gap-3 md:grid-cols-3">
                        <Field label={t("mkt.fields.starts_at")}>
                            <DateTimeInput value={f.startsAt} onChange={(v) => v && set("startsAt", v)} />
                        </Field>
                        <Field label={t("mkt.fields.ends_at")} hint={t("mkt.empty_open_ended")}>
                            <DateTimeInput value={f.endsAt} onChange={(v) => set("endsAt", v)} />
                        </Field>
                        <Field label={t("mkt.fields.priority")} hint={t("mkt.ads.priority_hint")}>
                            <Input type="number" min={-1000} max={1000} value={f.priority} onChange={(e) => set("priority", Number(e.target.value))} />
                        </Field>
                    </div>
                    <Field label={t("mkt.fields.campaign_link")} hint={t("mkt.ads.campaign_link_hint")}>
                        <select className={selectClass} value={f.campaignId ?? ""} onChange={(e) => set("campaignId", e.target.value || null)}>
                            <option value="">—</option>
                            {campaigns.data?.items.map((c) => (
                                <option key={c.id} value={c.id}>
                                    {pick(c.titleAr, c.titleEn)}
                                </option>
                            ))}
                        </select>
                    </Field>
                    {!ad ? <Notice text={t("mkt.ads.created_as_draft")} /> : null}
                    <ErrorText error={error} />
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>
                        {t("common.cancel")}
                    </Button>
                    <Button disabled={save.isPending || !f.imageKey || (f.source === AdSource.MERCHANT && !f.vendorId)} onClick={() => save.mutate()} data-testid="ad-save">
                        {t("common.save")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
