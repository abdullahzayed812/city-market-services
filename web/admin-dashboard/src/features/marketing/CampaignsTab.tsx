import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import {
    CampaignOfferKind,
    CampaignStatus,
    MARKETING_LIMITS,
    MarketingImagePurpose,
    VendorType,
    campaignAdminActions,
    type MarketingCampaign,
    type MarketingCampaignInput,
} from "@city-market/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { Notice, Row } from "@/features/app-experience/MemBits";
import { fmt, handleMktWriteError, mktApi, mktErrorText, mktKeys, MKT_POLL_MS, omit, pick, useCategoryOptions, useStoreOptions } from "./mkt";
import { DateTimeInput, ErrorText, Field, Loading, MarketingImageField, NoteDialog, selectClass, StatusBadge, textareaClass } from "./MktBits";

// Admin campaigns: invitations for stores to submit offers. Once published, the rules merchants
// rely on (window, discount bounds, eligibility, kind, product limit) are locked by the server;
// the form shows them read-only.

const FILTERS = ["ALL", ...Object.values(CampaignStatus)] as const;

const emptyCampaign = (now = Date.now()): MarketingCampaignInput => ({
    titleAr: "",
    titleEn: "",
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
    offerKind: CampaignOfferKind.STANDARD,
    startsAt: new Date(now + 86_400_000).toISOString(),
    endsAt: new Date(now + 15 * 86_400_000).toISOString(),
    participationDeadline: new Date(now + 7 * 86_400_000).toISOString(),
    minDiscountPct: 5,
    maxDiscountPct: 30,
    maxProductsPerVendor: null,
    eligibleVendorTypes: [],
    eligibleVendorIds: [],
    eligibleCategoryIds: [],
    customerVisible: true,
    featured: false,
});

const toInput = (c: MarketingCampaign): MarketingCampaignInput =>
    omit(c, ["id", "status", "displayStatus", "participationOpen", "revision", "publishedAt", "createdAt", "updatedAt", "bannerImageUrl"]);

export const CampaignsTab: React.FC<{ canManage: boolean }> = ({ canManage }) => {
    const { t } = useTranslation();
    const [filter, setFilter] = useState<(typeof FILTERS)[number]>("ALL");
    const [editing, setEditing] = useState<MarketingCampaign | "new" | null>(null);
    const list = useQuery({
        queryKey: mktKeys.campaigns(filter),
        queryFn: () => mktApi.listCampaigns({ status: filter === "ALL" ? undefined : (filter as CampaignStatus), limit: 200 }),
        refetchInterval: MKT_POLL_MS,
    });
    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                    {FILTERS.map((f) => (
                        <Button key={f} size="sm" variant={f === filter ? "default" : "outline"} onClick={() => setFilter(f)}>
                            {f === "ALL" ? t("common.all") : t(`mkt.status.${f}`)}
                        </Button>
                    ))}
                </div>
                {canManage ? (
                    <Button onClick={() => setEditing("new")} data-testid="campaign-new">
                        <Plus className="h-4 w-4" /> {t("mkt.campaigns.new")}
                    </Button>
                ) : null}
            </div>
            {list.isLoading ? (
                <Loading />
            ) : list.error ? (
                <Notice tone="error" text={mktErrorText(list.error)} />
            ) : list.data!.items.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("mkt.campaigns.empty")}</p>
            ) : (
                <div className="grid gap-3 md:grid-cols-2">
                    {list.data!.items.map((c) => (
                        <CampaignCard key={c.id} c={c} canManage={canManage} onEdit={() => setEditing(c)} />
                    ))}
                </div>
            )}
            {editing ? <CampaignForm campaign={editing === "new" ? null : editing} onClose={() => setEditing(null)} /> : null}
        </div>
    );
};

const CampaignCard: React.FC<{ c: MarketingCampaign; canManage: boolean; onEdit: () => void }> = ({ c, canManage, onEdit }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const [action, setAction] = useState<"publish" | "pause" | "archive" | null>(null);
    const [error, setError] = useState<string | null>(null);
    const a = campaignAdminActions(c);
    const run = useMutation({
        mutationFn: (x: "publish" | "pause" | "archive") => mktApi.campaignAction(c.id, x, c.revision),
        onSuccess: (_r, x) => {
            qc.invalidateQueries({ queryKey: mktKeys.root });
            toast({ title: t(`mkt.campaigns.done.${x}`) });
            setAction(null);
        },
        onError: (err) => setError(handleMktWriteError(err, qc)),
    });
    return (
        <Card data-testid={`campaign-${c.id}`}>
            <CardContent className="space-y-3 p-4">
                {c.bannerImageUrl ? <img src={c.bannerImageUrl} alt="" className="aspect-video w-full rounded-md object-cover" /> : null}
                <div className="flex items-start justify-between gap-2">
                    <div>
                        <p className="font-semibold">{pick(c.titleAr, c.titleEn)}</p>
                        <p className="text-xs text-muted-foreground">{t(`mkt.campaigns.kind.${c.offerKind}`)}</p>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                        <StatusBadge status={c.status} />
                        {c.status === CampaignStatus.PUBLISHED ? <StatusBadge status={c.displayStatus} /> : null}
                    </div>
                </div>
                <div className="divide-y">
                    <Row label={t("mkt.fields.window")}>
                        {fmt(c.startsAt)} → {fmt(c.endsAt)}
                    </Row>
                    <Row label={t("mkt.fields.deadline")}>{fmt(c.participationDeadline)}</Row>
                    <Row label={t("mkt.fields.discount_range")}>
                        {c.minDiscountPct}% – {c.maxDiscountPct}%
                    </Row>
                    <Row label={t("mkt.fields.eligibility")}>
                        {c.eligibleVendorIds.length || c.eligibleVendorTypes.length ? t("mkt.campaigns.restricted", { types: c.eligibleVendorTypes.length, stores: c.eligibleVendorIds.length }) : t("mkt.campaigns.all_stores")}
                    </Row>
                </div>
                {canManage ? (
                    <div className="flex flex-wrap gap-2">
                        {a.edit ? (
                            <Button size="sm" variant="outline" onClick={onEdit}>
                                {t("common.edit")}
                            </Button>
                        ) : null}
                        {a.publish ? (
                            <Button size="sm" onClick={() => setAction("publish")} data-testid="campaign-publish">
                                {t("mkt.campaigns.publish")}
                            </Button>
                        ) : null}
                        {a.pause ? (
                            <Button size="sm" variant="outline" onClick={() => setAction("pause")}>
                                {t("mkt.campaigns.pause")}
                            </Button>
                        ) : null}
                        {a.archive ? (
                            <Button size="sm" variant="ghost" onClick={() => setAction("archive")}>
                                {t("mkt.campaigns.archive")}
                            </Button>
                        ) : null}
                    </div>
                ) : null}
            </CardContent>
            {action ? (
                <NoteDialog
                    open
                    withNote={false}
                    title={t(`mkt.campaigns.confirm.${action}_title`)}
                    body={t(`mkt.campaigns.confirm.${action}_body`)}
                    confirmLabel={t(`mkt.campaigns.${action}`)}
                    destructive={action === "archive"}
                    busy={run.isPending}
                    error={error}
                    onConfirm={() => run.mutate(action)}
                    onClose={() => {
                        setAction(null);
                        setError(null);
                    }}
                />
            ) : null}
        </Card>
    );
};

/** Checkbox list with a filter box (stores, categories). */
export const MultiPick: React.FC<{ options: Array<{ id: string; label: string }>; value: string[]; onChange: (v: string[]) => void; disabled?: boolean; max?: number }> = ({
    options,
    value,
    onChange,
    disabled,
    max,
}) => {
    const { t } = useTranslation();
    const [q, setQ] = useState("");
    const shown = options.filter((o) => o.label.toLowerCase().includes(q.toLowerCase())).slice(0, 200);
    return (
        <div className="space-y-2 rounded-md border p-2">
            <Input placeholder={t("common.search")} value={q} onChange={(e) => setQ(e.target.value)} disabled={disabled} />
            <div className="max-h-40 space-y-1 overflow-y-auto">
                {shown.map((o) => {
                    const checked = value.includes(o.id);
                    return (
                        <label key={o.id} className="flex items-center gap-2 text-sm">
                            <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabled || (!checked && max !== undefined && value.length >= max)}
                                onChange={() => onChange(checked ? value.filter((x) => x !== o.id) : [...value, o.id])}
                            />
                            {o.label}
                        </label>
                    );
                })}
            </div>
            <p className="text-xs text-muted-foreground">{t("mkt.selected", { count: value.length })}</p>
        </div>
    );
};


const CampaignForm: React.FC<{ campaign: MarketingCampaign | null; onClose: () => void }> = ({ campaign, onClose }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const [f, setF] = useState<MarketingCampaignInput>(campaign ? toInput(campaign) : emptyCampaign());
    const [bannerUrl, setBannerUrl] = useState<string | null>(campaign?.bannerImageUrl ?? null);
    const [error, setError] = useState<string | null>(null);
    const locked = campaign ? campaignAdminActions(campaign).rulesLocked : false;
    const stores = useStoreOptions();
    const categories = useCategoryOptions();
    const set = <K extends keyof MarketingCampaignInput>(k: K, v: MarketingCampaignInput[K]) => setF((x) => ({ ...x, [k]: v }));
    const text = (k: keyof MarketingCampaignInput) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(k, (e.target.value || null) as never);
    const save = useMutation({
        mutationFn: () => (campaign ? mktApi.updateCampaign(campaign.id, f, campaign.revision) : mktApi.createCampaign(f)),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: mktKeys.root });
            toast({ title: t(campaign ? "mkt.campaigns.saved" : "mkt.campaigns.created") });
            onClose();
        },
        onError: (err) => setError(handleMktWriteError(err, qc)),
    });
    const bilingual = (label: string, ar: keyof MarketingCampaignInput, en: keyof MarketingCampaignInput, area = false) => (
        <div className="grid gap-3 md:grid-cols-2">
            {[ar, en].map((k, i) => (
                <Field key={k} label={`${label} (${i === 0 ? "عربي" : "English"})`}>
                    {area ? (
                        <textarea className={textareaClass} dir={i === 0 ? "rtl" : "ltr"} maxLength={4000} value={(f[k] as string | null) ?? ""} onChange={text(k)} />
                    ) : (
                        <Input dir={i === 0 ? "rtl" : "ltr"} maxLength={160} value={(f[k] as string | null) ?? ""} onChange={text(k)} data-testid={`campaign-${k}`} />
                    )}
                </Field>
            ))}
        </div>
    );
    return (
        <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
            <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>{campaign ? t("mkt.campaigns.edit") : t("mkt.campaigns.new")}</DialogTitle>
                </DialogHeader>
                <div className="space-y-4">
                    {locked ? <Notice tone="warning" text={t("mkt.campaigns.rules_locked")} /> : null}
                    {bilingual(t("mkt.fields.title"), "titleAr", "titleEn")}
                    {bilingual(t("mkt.fields.description"), "descriptionAr", "descriptionEn", true)}
                    {bilingual(t("mkt.fields.objectives"), "objectivesAr", "objectivesEn", true)}
                    {bilingual(t("mkt.fields.instructions"), "instructionsAr", "instructionsEn", true)}
                    {bilingual(t("mkt.fields.terms"), "termsAr", "termsEn", true)}
                    {bilingual(t("mkt.fields.benefits"), "benefitsAr", "benefitsEn", true)}
                    <Field label={t("mkt.fields.banner")}>
                        <MarketingImageField
                            purpose={MarketingImagePurpose.CAMPAIGN_BANNER}
                            imageUrl={bannerUrl}
                            onUploaded={(r) => {
                                set("bannerImageKey", r.key);
                                setBannerUrl(r.url);
                            }}
                        />
                    </Field>
                    <div className="grid gap-3 md:grid-cols-3">
                        <Field label={t("mkt.fields.starts_at")}>
                            <DateTimeInput value={f.startsAt} disabled={locked} onChange={(v) => v && set("startsAt", v)} />
                        </Field>
                        <Field label={t("mkt.fields.ends_at")}>
                            <DateTimeInput value={f.endsAt} disabled={locked} onChange={(v) => v && set("endsAt", v)} />
                        </Field>
                        <Field label={t("mkt.fields.deadline")} hint={locked ? t("mkt.campaigns.deadline_later_only") : undefined}>
                            <DateTimeInput value={f.participationDeadline} onChange={(v) => v && set("participationDeadline", v)} />
                        </Field>
                    </div>
                    <div className="grid gap-3 md:grid-cols-4">
                        <Field label={t("mkt.fields.offer_kind")} hint={f.offerKind === CampaignOfferKind.FLASH ? t("mkt.campaigns.flash_hint") : t("mkt.campaigns.standard_hint")}>
                            <select className={selectClass} disabled={locked} value={f.offerKind} onChange={(e) => set("offerKind", e.target.value as CampaignOfferKind)}>
                                {Object.values(CampaignOfferKind).map((k) => (
                                    <option key={k} value={k}>
                                        {t(`mkt.campaigns.kind.${k}`)}
                                    </option>
                                ))}
                            </select>
                        </Field>
                        <Field label={t("mkt.fields.min_discount")}>
                            <Input type="number" min={1} max={MARKETING_LIMITS.maxDiscountPct} disabled={locked} value={f.minDiscountPct} onChange={(e) => set("minDiscountPct", Number(e.target.value))} />
                        </Field>
                        <Field label={t("mkt.fields.max_discount")} hint={t("mkt.campaigns.max_cap", { pct: MARKETING_LIMITS.maxDiscountPct })}>
                            <Input type="number" min={1} max={MARKETING_LIMITS.maxDiscountPct} disabled={locked} value={f.maxDiscountPct} onChange={(e) => set("maxDiscountPct", Number(e.target.value))} />
                        </Field>
                        <Field label={t("mkt.fields.max_products")} hint={t("mkt.campaigns.empty_no_limit")}>
                            <Input
                                type="number"
                                min={1}
                                disabled={locked}
                                value={f.maxProductsPerVendor ?? ""}
                                onChange={(e) => set("maxProductsPerVendor", e.target.value ? Number(e.target.value) : null)}
                            />
                        </Field>
                    </div>
                    <Field label={t("mkt.fields.eligible_types")} hint={t("mkt.campaigns.eligibility_hint")}>
                        <div className="flex flex-wrap gap-3">
                            {Object.values(VendorType).map((vt) => (
                                <label key={vt} className="flex items-center gap-1 text-sm">
                                    <input
                                        type="checkbox"
                                        disabled={locked}
                                        checked={f.eligibleVendorTypes.includes(vt)}
                                        onChange={() => set("eligibleVendorTypes", f.eligibleVendorTypes.includes(vt) ? f.eligibleVendorTypes.filter((x) => x !== vt) : [...f.eligibleVendorTypes, vt])}
                                    />
                                    {t(`vendors.types.${vt.toLowerCase()}`, vt)}
                                </label>
                            ))}
                        </div>
                    </Field>
                    <div className="grid gap-3 md:grid-cols-2">
                        <Field label={t("mkt.fields.eligible_stores")}>
                            <MultiPick options={stores} value={f.eligibleVendorIds} disabled={locked} onChange={(v) => set("eligibleVendorIds", v)} max={200} />
                        </Field>
                        <Field label={t("mkt.fields.eligible_categories")} hint={t("mkt.campaigns.categories_hint")}>
                            <MultiPick options={categories} value={f.eligibleCategoryIds} disabled={locked} onChange={(v) => set("eligibleCategoryIds", v)} max={200} />
                        </Field>
                    </div>
                    <div className="flex flex-wrap gap-6 text-sm">
                        <label className="flex items-center gap-2">
                            <input type="checkbox" checked={f.customerVisible} onChange={(e) => set("customerVisible", e.target.checked)} /> {t("mkt.fields.customer_visible")}
                        </label>
                        <label className="flex items-center gap-2">
                            <input type="checkbox" checked={f.featured} onChange={(e) => set("featured", e.target.checked)} /> {t("mkt.fields.featured")}
                        </label>
                    </div>
                    <ErrorText error={error} />
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>
                        {t("common.cancel")}
                    </Button>
                    <Button disabled={save.isPending || !f.titleAr.trim() || !f.titleEn.trim()} onClick={() => save.mutate()} data-testid="campaign-save">
                        {t("common.save")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
