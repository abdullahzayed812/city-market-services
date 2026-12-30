import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Eye, Pencil, Plus, Trash2 } from "lucide-react";
import {
    AD_PLACEMENTS,
    ClientPlatform,
    HOME_LAYOUT_LIMITS,
    HOME_SOURCE_MODES,
    homeSourceWithMode,
    newHomeSection,
    HOME_SECTION_RULES,
    HomeSectionStyle,
    HomeSectionType,
    MarketingApp,
    MarketingHomeLayoutError,
    VendorType,
    type HomeLayoutIssue,
    type HomeSection,
    type HomeSectionSource,
} from "@city-market/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { Notice } from "@/features/app-experience/MemBits";
import { fmt, handleMktWriteError, isAr, mktApi, mktErrorText, mktKeys, pick, useCategoryOptions, useStoreOptions } from "./mkt";
import { DateTimeInput, ErrorText, Field, Loading, NoteDialog, selectClass } from "./MktBits";
import { MultiPick } from "./CampaignsTab";

// Customer homepage editor. The admin edits a local copy of the draft, saves it (the server
// validates every section and reports problems per section), previews it as a customer would
// get it, then publishes it as a new immutable version. Rollback publishes an old version again.

const uuid = () =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16));


export const HomeTab: React.FC = () => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const draft = useQuery({ queryKey: mktKeys.home, queryFn: mktApi.getHomeDraft });
    const versions = useQuery({ queryKey: mktKeys.homeVersions, queryFn: mktApi.listHomeVersions });
    // Local edits; null = follow the server's draft
    const [local, setSections] = useState<HomeSection[] | null>(null);
    const sections = local ?? draft.data?.sections ?? null;
    const [issues, setIssues] = useState<HomeLayoutIssue[]>([]);
    const [editing, setEditing] = useState<number | null>(null);
    const [adding, setAdding] = useState(false);
    const [publishing, setPublishing] = useState(false);
    const [rollback, setRollback] = useState<number | null>(null);
    const [preview, setPreview] = useState<Awaited<ReturnType<typeof mktApi.previewHome>> | null>(null);
    const [error, setError] = useState<string | null>(null);

    const dirty = useMemo(() => !!draft.data && !!sections && JSON.stringify(sections) !== JSON.stringify(draft.data.sections), [draft.data, sections]);

    const onLayoutError = (err: unknown) => {
        if (err instanceof MarketingHomeLayoutError) setIssues(err.issues);
        setError(handleMktWriteError(err, qc));
    };
    const save = useMutation({
        mutationFn: () => mktApi.saveHomeDraft(sections!, draft.data!.draftRevision),
        onSuccess: (d) => {
            setIssues([]);
            setError(null);
            qc.setQueryData(mktKeys.home, d);
            setSections(null);
            toast({ title: t("mkt.home.saved") });
        },
        onError: onLayoutError,
    });
    const runPreview = useMutation({
        mutationFn: () => mktApi.previewHome(sections ?? undefined),
        onSuccess: (p) => {
            setIssues([]);
            setPreview(p);
        },
        onError: onLayoutError,
    });
    const publish = useMutation({
        mutationFn: (note: string) => mktApi.publishHome(draft.data!.draftRevision, note || null),
        onSuccess: (d) => {
            qc.invalidateQueries({ queryKey: mktKeys.root });
            qc.setQueryData(mktKeys.home, d);
            setSections(null);
            setPublishing(false);
            toast({ title: t("mkt.home.published", { version: d.publishedVersion }) });
        },
        onError: (err) => setError(handleMktWriteError(err, qc)),
    });
    const doRollback = useMutation({
        mutationFn: ({ version, note }: { version: number; note: string }) => mktApi.rollbackHome(version, draft.data!.draftRevision, note || null),
        onSuccess: (d) => {
            qc.invalidateQueries({ queryKey: mktKeys.root });
            qc.setQueryData(mktKeys.home, d);
            setSections(null);
            setRollback(null);
            toast({ title: t("mkt.home.published", { version: d.publishedVersion }) });
        },
        onError: (err) => setError(handleMktWriteError(err, qc)),
    });

    if (draft.isLoading || !sections) return draft.error ? <Notice tone="error" text={mktErrorText(draft.error)} /> : <Loading />;
    const d = draft.data!;
    const move = (i: number, by: number) => {
        const j = i + by;
        if (j < 0 || j >= sections.length) return;
        const next = [...sections];
        [next[i], next[j]] = [next[j], next[i]];
        setSections(next);
    };
    const usedSingles = new Set(sections.filter((s) => HOME_SECTION_RULES[s.type].single).map((s) => s.type));

    return (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
            <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm text-muted-foreground">
                        {d.publishedVersion ? t("mkt.home.live_version", { version: d.publishedVersion }) : t("mkt.home.live_default")}
                        {" · "}
                        {d.isDefault ? t("mkt.home.draft_default") : t("mkt.home.draft_revision", { revision: d.draftRevision, at: fmt(d.updatedAt) })}
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <Button variant="outline" onClick={() => setAdding(true)} disabled={sections.length >= HOME_LAYOUT_LIMITS.maxSections}>
                            <Plus className="h-4 w-4" /> {t("mkt.home.add")}
                        </Button>
                        <Button variant="outline" onClick={() => runPreview.mutate()} disabled={runPreview.isPending} data-testid="home-preview">
                            <Eye className="h-4 w-4" /> {t("mkt.home.preview")}
                        </Button>
                        <Button variant="outline" disabled={!dirty || save.isPending} onClick={() => save.mutate()} data-testid="home-save">
                            {t("mkt.home.save")}
                        </Button>
                        <Button disabled={dirty || d.isDefault} onClick={() => setPublishing(true)} data-testid="home-publish" title={dirty ? t("mkt.home.save_first") : undefined}>
                            {t("mkt.home.publish")}
                        </Button>
                    </div>
                </div>
                {dirty ? <Notice tone="warning" text={t("mkt.home.unsaved")} /> : null}
                {issues.some((x) => x.index === -1) ? <Notice tone="error" text={issues.filter((x) => x.index === -1).map((x) => t(`mkt.layout_issue.${x.code}`, x.code)).join(" · ")} /> : null}
                <ErrorText error={error} />
                <div className="space-y-2">
                    {sections.map((s, i) => {
                        const own = issues.filter((x) => x.index === i);
                        return (
                            <Card key={s.id} className={own.length ? "border-red-400" : undefined} data-testid={`home-section-${i}`}>
                                <CardContent className="flex flex-wrap items-center justify-between gap-3 p-3">
                                    <div className="min-w-0 space-y-0.5">
                                        <p className={`font-medium ${s.enabled ? "" : "text-muted-foreground line-through"}`}>
                                            {i + 1}. {t(`mkt.section.${s.type}`)}
                                            {s.title ? ` — ${pick(s.title.ar, s.title.en)}` : ""}
                                        </p>
                                        <p className="text-xs text-muted-foreground">
                                            {sourceLabel(s.source, t)} · {t(`mkt.style.${s.style}`)} · {t("mkt.home.limit", { n: s.limit })}
                                            {s.visibility.platforms?.length ? ` · ${s.visibility.platforms.join("/")}` : ""}
                                            {s.visibility.startsAt || s.visibility.endsAt ? ` · ${fmt(s.visibility.startsAt)} → ${fmt(s.visibility.endsAt)}` : ""}
                                        </p>
                                        {own.length ? <p className="text-xs text-red-600">{own.map((x) => `${x.field}: ${t(`mkt.layout_issue.${x.code}`, x.code)}`).join(" · ")}</p> : null}
                                    </div>
                                    <div className="flex items-center gap-1">
                                        <label className="me-2 flex items-center gap-1 text-xs">
                                            <input type="checkbox" checked={s.enabled} onChange={(e) => setSections(sections.map((x, k) => (k === i ? { ...x, enabled: e.target.checked } : x)))} />
                                            {t("mkt.home.enabled")}
                                        </label>
                                        <Button size="icon" variant="ghost" aria-label={t("mkt.home.up")} disabled={i === 0} onClick={() => move(i, -1)}>
                                            <ArrowUp className="h-4 w-4" />
                                        </Button>
                                        <Button size="icon" variant="ghost" aria-label={t("mkt.home.down")} disabled={i === sections.length - 1} onClick={() => move(i, 1)}>
                                            <ArrowDown className="h-4 w-4" />
                                        </Button>
                                        <Button size="icon" variant="ghost" aria-label={t("common.edit")} onClick={() => setEditing(i)}>
                                            <Pencil className="h-4 w-4" />
                                        </Button>
                                        <Button size="icon" variant="ghost" aria-label={t("common.delete")} onClick={() => setSections(sections.filter((_, k) => k !== i))}>
                                            <Trash2 className="h-4 w-4" />
                                        </Button>
                                    </div>
                                </CardContent>
                            </Card>
                        );
                    })}
                </div>
            </div>

            <div className="space-y-4">
                <Card>
                    <CardContent className="space-y-2 p-4">
                        <p className="font-semibold">{t("mkt.home.preview_title")}</p>
                        {preview ? (
                            <ul className="space-y-2 text-sm" data-testid="home-preview-result">
                                {preview.sections.map((s) => (
                                    <li key={s.id} className="rounded-md border p-2">
                                        <p className="font-medium">
                                            {t(`mkt.section.${s.type}`)}
                                            {s.title ? ` — ${pick(s.title.ar, s.title.en)}` : ""}
                                            {!s.visibleNow ? ` (${t("mkt.home.hidden_now")})` : ""}
                                        </p>
                                        <p className="text-xs text-muted-foreground">
                                            {s.items.length
                                                ? s.items
                                                      .slice(0, 5)
                                                      .map((x) => previewLabel(x))
                                                      .join(", ")
                                                : t("mkt.home.no_items")}
                                        </p>
                                    </li>
                                ))}
                                {sections.filter((s) => s.enabled).length > preview.sections.length ? <li className="text-xs text-muted-foreground">{t("mkt.home.empty_sections_hidden")}</li> : null}
                            </ul>
                        ) : (
                            <p className="text-sm text-muted-foreground">{t("mkt.home.preview_hint")}</p>
                        )}
                    </CardContent>
                </Card>
                <Card>
                    <CardContent className="space-y-2 p-4">
                        <p className="font-semibold">{t("mkt.home.versions")}</p>
                        {versions.data?.length ? (
                            <ul className="space-y-1 text-sm">
                                {versions.data.map((v) => (
                                    <li key={v.version} className="flex items-center justify-between gap-2 border-b py-1">
                                        <span>
                                            v{v.version} · {fmt(v.publishedAt)} · {t("mkt.home.sections_n", { n: v.sectionCount })}
                                            {v.note ? ` — ${v.note}` : ""}
                                            {v.version === d.publishedVersion ? ` (${t("mkt.home.live")})` : ""}
                                        </span>
                                        {v.version !== d.publishedVersion ? (
                                            <Button size="sm" variant="ghost" disabled={dirty} onClick={() => setRollback(v.version)}>
                                                {t("mkt.home.rollback")}
                                            </Button>
                                        ) : null}
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <p className="text-sm text-muted-foreground">{t("mkt.home.no_versions")}</p>
                        )}
                    </CardContent>
                </Card>
            </div>

            {adding ? (
                <AddSectionDialog
                    used={usedSingles}
                    onAdd={(type) => {
                        setSections([...sections, newHomeSection(type, uuid())]);
                        setAdding(false);
                        setEditing(sections.length);
                    }}
                    onClose={() => setAdding(false)}
                />
            ) : null}
            {editing !== null && sections[editing] ? (
                <SectionDialog
                    section={sections[editing]}
                    onSave={(s) => {
                        setSections(sections.map((x, k) => (k === editing ? s : x)));
                        setEditing(null);
                    }}
                    onClose={() => setEditing(null)}
                />
            ) : null}
            {publishing ? (
                <NoteDialog
                    open
                    title={t("mkt.home.confirm_publish_title")}
                    body={t("mkt.home.confirm_publish_body")}
                    confirmLabel={t("mkt.home.publish")}
                    busy={publish.isPending}
                    error={error}
                    onConfirm={(note) => publish.mutate(note)}
                    onClose={() => setPublishing(false)}
                />
            ) : null}
            {rollback !== null ? (
                <NoteDialog
                    open
                    title={t("mkt.home.confirm_rollback_title", { version: rollback })}
                    body={t("mkt.home.confirm_rollback_body")}
                    confirmLabel={t("mkt.home.rollback")}
                    busy={doRollback.isPending}
                    error={error}
                    onConfirm={(note) => doRollback.mutate({ version: rollback, note })}
                    onClose={() => setRollback(null)}
                />
            ) : null}
        </div>
    );
};

type PreviewItem = { id?: string; name?: string; shopName?: string; title?: { ar?: string | null; en?: string | null } | null };
const previewLabel = (raw: unknown): string => {
    const x = (raw ?? {}) as PreviewItem;
    return x.name || x.shopName || (x.title ? pick(x.title.ar, x.title.en) : "") || x.id || "";
};

// The fields any section source may have; which apply depends on kind and mode
type SourceFields = {
    kind: string;
    mode?: string;
    placementKey?: string;
    campaignId?: string;
    radiusKm?: number;
    vendorType?: string;
    days?: number;
    categoryId?: string;
    vendorIds?: string[];
    categoryIds?: string[];
    productIds?: string[];
};

const sourceLabel = (s: HomeSectionSource, t: (k: string) => string): string => {
    switch (s.kind) {
        case "NONE":
            return t("mkt.source.NONE");
        case "PLACEMENT":
            return s.placementKey;
        case "CAMPAIGN":
            return t("mkt.source.CAMPAIGN");
        default:
            return t(`mkt.source.${s.kind}_${s.mode}`);
    }
};

const AddSectionDialog: React.FC<{ used: Set<HomeSectionType>; onAdd: (t: HomeSectionType) => void; onClose: () => void }> = ({ used, onAdd, onClose }) => {
    const { t } = useTranslation();
    return (
        <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{t("mkt.home.add")}</DialogTitle>
                </DialogHeader>
                <div className="grid gap-2 sm:grid-cols-2">
                    {Object.values(HomeSectionType).map((type) => (
                        <Button key={type} variant="outline" disabled={used.has(type)} onClick={() => onAdd(type)} data-testid={`home-add-${type}`}>
                            {t(`mkt.section.${type}`)}
                        </Button>
                    ))}
                </div>
            </DialogContent>
        </Dialog>
    );
};

const SectionDialog: React.FC<{ section: HomeSection; onSave: (s: HomeSection) => void; onClose: () => void }> = ({ section, onSave, onClose }) => {
    const { t } = useTranslation();
    const [s, setS] = useState<HomeSection>(section);
    const rule = HOME_SECTION_RULES[s.type];
    const stores = useStoreOptions();
    const categories = useCategoryOptions();
    const campaigns = useQuery({ queryKey: mktKeys.campaigns("lookup"), queryFn: () => mktApi.listCampaigns({ limit: 200 }) });
    const src = s.source as SourceFields;
    const setSrc = (patch: Partial<SourceFields>) => setS((x) => ({ ...x, source: { ...(x.source as SourceFields), ...patch } as HomeSectionSource }));
    const setVis = (patch: Partial<HomeSection["visibility"]>) => setS((x) => ({ ...x, visibility: { ...x.visibility, ...patch } }));
    const modes = HOME_SOURCE_MODES;
    const campaignSelect = (value: string, onChange: (v: string) => void) => (
        <select className={selectClass} value={value} onChange={(e) => onChange(e.target.value)}>
            <option value="">—</option>
            {campaigns.data?.items.map((c) => (
                <option key={c.id} value={c.id}>
                    {pick(c.titleAr, c.titleEn)} ({t(`mkt.status.${c.status}`)})
                </option>
            ))}
        </select>
    );
    return (
        <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
            <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>{t(`mkt.section.${s.type}`)}</DialogTitle>
                </DialogHeader>
                <div className="space-y-4">
                    {rule.titled ? (
                        <div className="grid gap-3 md:grid-cols-2">
                            <Field label={`${t("mkt.fields.title")} (عربي)`}>
                                <Input dir="rtl" maxLength={HOME_LAYOUT_LIMITS.maxTitle} value={s.title?.ar ?? ""} onChange={(e) => setS({ ...s, title: { ar: e.target.value, en: s.title?.en ?? "" } })} />
                            </Field>
                            <Field label={`${t("mkt.fields.title")} (English)`}>
                                <Input maxLength={HOME_LAYOUT_LIMITS.maxTitle} value={s.title?.en ?? ""} onChange={(e) => setS({ ...s, title: { ar: s.title?.ar ?? "", en: e.target.value } })} />
                            </Field>
                        </div>
                    ) : null}
                    <div className="grid gap-3 md:grid-cols-3">
                        <Field label={t("mkt.fields.style")}>
                            <select className={selectClass} value={s.style} onChange={(e) => setS({ ...s, style: e.target.value as HomeSectionStyle })}>
                                {rule.styles.map((st) => (
                                    <option key={st} value={st}>
                                        {t(`mkt.style.${st}`)}
                                    </option>
                                ))}
                            </select>
                        </Field>
                        {rule.source !== "NONE" ? (
                            <Field label={t("mkt.fields.limit")}>
                                <Input type="number" min={1} max={HOME_LAYOUT_LIMITS.maxLimit} value={s.limit} onChange={(e) => setS({ ...s, limit: Number(e.target.value) })} />
                            </Field>
                        ) : null}
                        {["STORES", "PRODUCTS", "OFFERS"].includes(rule.source) ? (
                            <label className="flex items-center gap-2 pt-6 text-sm">
                                <input type="checkbox" checked={s.showSeeAll} onChange={(e) => setS({ ...s, showSeeAll: e.target.checked })} /> {t("mkt.fields.see_all")}
                            </label>
                        ) : null}
                    </div>

                    {rule.source === "PLACEMENT" ? (
                        <Field label={t("mkt.fields.placement")}>
                            <select className={selectClass} value={src.placementKey} onChange={(e) => setSrc({ placementKey: e.target.value })}>
                                {AD_PLACEMENTS.filter((p) => p.app === MarketingApp.CUSTOMER).map((p) => (
                                    <option key={p.key} value={p.key}>
                                        {isAr() ? p.descriptionAr : p.descriptionEn}
                                    </option>
                                ))}
                            </select>
                        </Field>
                    ) : null}
                    {rule.source === "CAMPAIGN" ? <Field label={t("mkt.fields.campaign")}>{campaignSelect(src.campaignId ?? "", (v) => setSrc({ campaignId: v }))}</Field> : null}
                    {modes[rule.source] ? (
                        <Field label={t("mkt.fields.source")}>
                            <select
                                className={selectClass}
                                value={src.mode}
                                // Switching mode resets that mode's own fields to safe defaults
                                onChange={(e) => setS((x) => ({ ...x, source: homeSourceWithMode(rule.source, e.target.value) }))}
                            >
                                {modes[rule.source]!.map((m) => (
                                    <option key={m} value={m}>
                                        {t(`mkt.source.${rule.source}_${m}`)}
                                    </option>
                                ))}
                            </select>
                        </Field>
                    ) : null}
                    {src.mode === "NEARBY" ? (
                        <Field label={t("mkt.fields.radius")} hint={t("mkt.home.nearby_hint")}>
                            <Input type="number" min={1} max={HOME_LAYOUT_LIMITS.maxRadiusKm} value={src.radiusKm} onChange={(e) => setSrc({ radiusKm: Number(e.target.value) })} />
                        </Field>
                    ) : null}
                    {src.mode === "BY_TYPE" ? (
                        <Field label={t("mkt.fields.vendor_type")}>
                            <select className={selectClass} value={src.vendorType} onChange={(e) => setSrc({ vendorType: e.target.value })}>
                                {Object.values(VendorType).map((v) => (
                                    <option key={v} value={v}>
                                        {t(`vendors.types.${v.toLowerCase()}`, v)}
                                    </option>
                                ))}
                            </select>
                        </Field>
                    ) : null}
                    {src.mode === "BEST_SELLING" ? (
                        <Field label={t("mkt.fields.days")}>
                            <Input type="number" min={1} max={HOME_LAYOUT_LIMITS.maxBestSellingDays} value={src.days} onChange={(e) => setSrc({ days: Number(e.target.value) })} />
                        </Field>
                    ) : null}
                    {src.mode === "CATEGORY" ? (
                        <Field label={t("common.category")}>
                            <select className={selectClass} value={src.categoryId} onChange={(e) => setSrc({ categoryId: e.target.value })}>
                                <option value="">—</option>
                                {categories.map((c) => (
                                    <option key={c.id} value={c.id}>
                                        {c.label}
                                    </option>
                                ))}
                            </select>
                        </Field>
                    ) : null}
                    {src.mode === "CAMPAIGN" && rule.source === "OFFERS" ? <Field label={t("mkt.fields.campaign")}>{campaignSelect(src.campaignId ?? "", (v) => setSrc({ campaignId: v }))}</Field> : null}
                    {src.mode === "SELECTED" && rule.source === "STORES" ? (
                        <Field label={t("mkt.fields.eligible_stores")}>
                            <MultiPick options={stores} value={src.vendorIds ?? []} onChange={(v) => setSrc({ vendorIds: v })} max={HOME_LAYOUT_LIMITS.maxIds} />
                        </Field>
                    ) : null}
                    {src.mode === "SELECTED" && rule.source === "CATEGORIES" ? (
                        <Field label={t("mkt.fields.eligible_categories")}>
                            <MultiPick options={categories} value={src.categoryIds ?? []} onChange={(v) => setSrc({ categoryIds: v })} max={HOME_LAYOUT_LIMITS.maxIds} />
                        </Field>
                    ) : null}
                    {src.mode === "SELECTED" && rule.source === "PRODUCTS" ? (
                        <Field label={t("mkt.fields.product_ids")} hint={t("mkt.home.product_ids_hint", { max: HOME_LAYOUT_LIMITS.maxIds })}>
                            <textarea
                                className="flex min-h-[72px] w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs"
                                value={(src.productIds ?? []).join("\n")}
                                onChange={(e) =>
                                    setSrc({
                                        productIds: e.target.value
                                            .split(/[\s,]+/)
                                            .map((x) => x.trim())
                                            .filter(Boolean),
                                    })
                                }
                            />
                        </Field>
                    ) : null}

                    <div className="space-y-2 rounded-md border p-3">
                        <p className="text-sm font-medium">{t("mkt.home.visibility")}</p>
                        <div className="flex flex-wrap gap-4 text-sm">
                            {Object.values(ClientPlatform).map((p) => (
                                <label key={p} className="flex items-center gap-1">
                                    <input
                                        type="checkbox"
                                        checked={!s.visibility.platforms?.length || s.visibility.platforms.includes(p)}
                                        onChange={(e) => {
                                            const all = Object.values(ClientPlatform);
                                            const cur = s.visibility.platforms?.length ? s.visibility.platforms : all;
                                            const next = e.target.checked ? [...new Set([...cur, p])] : cur.filter((x) => x !== p);
                                            setVis({ platforms: next.length === all.length ? undefined : next });
                                        }}
                                    />
                                    {t(`mkt.platform.${p}`)}
                                </label>
                            ))}
                        </div>
                        <div className="grid gap-3 md:grid-cols-2">
                            <Field label={t("mkt.fields.min_android")}>
                                <Input placeholder="1.4.0" value={s.visibility.minVersion?.android ?? ""} onChange={(e) => setVis({ minVersion: { ...s.visibility.minVersion, android: e.target.value || undefined } })} />
                            </Field>
                            <Field label={t("mkt.fields.min_ios")}>
                                <Input placeholder="1.4.0" value={s.visibility.minVersion?.ios ?? ""} onChange={(e) => setVis({ minVersion: { ...s.visibility.minVersion, ios: e.target.value || undefined } })} />
                            </Field>
                            <Field label={t("mkt.fields.show_from")}>
                                <DateTimeInput value={s.visibility.startsAt ?? null} onChange={(v) => setVis({ startsAt: v })} />
                            </Field>
                            <Field label={t("mkt.fields.show_until")}>
                                <DateTimeInput value={s.visibility.endsAt ?? null} onChange={(v) => setVis({ endsAt: v })} />
                            </Field>
                        </div>
                    </div>
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>
                        {t("common.cancel")}
                    </Button>
                    <Button onClick={() => onSave(s)} data-testid="section-apply">
                        {t("mkt.home.apply")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
