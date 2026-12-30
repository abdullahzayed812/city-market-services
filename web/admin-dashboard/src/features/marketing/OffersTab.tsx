import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { OfferStatus, offerAdminActions, type MarketingOffer, type MarketingOfferDetail } from "@city-market/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { Notice, Row } from "@/features/app-experience/MemBits";
import { fmt, handleMktWriteError, mktApi, mktErrorText, mktKeys, MKT_POLL_MS, money, pick } from "./mkt";
import { Loading, NoteDialog, StatusBadge } from "./MktBits";

// Offer review: the queue (pending first, oldest submission first), and one offer's review
// panel with today's catalog price next to each line's reference price.

const FILTERS = ["PENDING_REVIEW", "APPROVED", "PAUSED", "REJECTED", "ALL"] as const;
type Action = "approve" | "reject" | "pause" | "resume";

export const OffersTab: React.FC<{ canApprove: boolean }> = ({ canApprove }) => {
    const { t } = useTranslation();
    const [params, setParams] = useSearchParams();
    const [filter, setFilter] = useState<(typeof FILTERS)[number]>("PENDING_REVIEW");
    const openId = params.get("offer");
    const list = useQuery({
        queryKey: mktKeys.offers(filter, ""),
        queryFn: () => mktApi.listOffers({ status: filter === "ALL" ? undefined : [filter as OfferStatus], limit: 100 }),
        refetchInterval: MKT_POLL_MS,
    });
    const open = (id: string | null) => {
        const next = new URLSearchParams(params);
        if (id) next.set("offer", id);
        else next.delete("offer");
        setParams(next, { replace: true });
    };

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
                {FILTERS.map((f) => (
                    <Button key={f} size="sm" variant={f === filter ? "default" : "outline"} onClick={() => setFilter(f)} data-testid={`offers-filter-${f}`}>
                        {f === "ALL" ? t("common.all") : t(`mkt.status.${f}`)}
                    </Button>
                ))}
                {list.data ? <span className="text-sm text-muted-foreground">{t("mkt.total", { count: list.data.total })}</span> : null}
            </div>
            {!canApprove ? <Notice text={t("mkt.offers.read_only")} /> : null}
            {list.isLoading ? (
                <Loading />
            ) : list.error ? (
                <Notice tone="error" text={mktErrorText(list.error)} />
            ) : list.data!.items.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("mkt.offers.empty")}</p>
            ) : (
                <div className="space-y-2">
                    {list.data!.items.map((o) => (
                        <OfferRow key={o.id} offer={o} onOpen={() => open(o.id)} />
                    ))}
                </div>
            )}
            {openId ? <OfferReview id={openId} canApprove={canApprove} onClose={() => open(null)} /> : null}
        </div>
    );
};

const OfferRow: React.FC<{ offer: MarketingOffer; onOpen: () => void }> = ({ offer: o, onOpen }) => {
    const { t } = useTranslation();
    const maxPct = Math.max(...o.items.map((i) => i.discountPct));
    return (
        <Card className="cursor-pointer transition-shadow hover:shadow-md" onClick={onOpen} data-testid={`offer-row-${o.id}`}>
            <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div className="space-y-1">
                    <p className="font-medium">{pick(o.titleAr, o.titleEn) || pick(o.campaign?.titleAr, o.campaign?.titleEn)}</p>
                    <p className="text-sm text-muted-foreground">
                        {pick(o.campaign?.titleAr, o.campaign?.titleEn)} · {t("mkt.offers.items", { count: o.items.length })} · {t("mkt.offers.up_to", { pct: maxPct })}
                    </p>
                    <p className="text-xs text-muted-foreground">
                        {fmt(o.startsAt)} → {fmt(o.endsAt)}
                        {o.submittedAt ? ` · ${t("mkt.offers.submitted")} ${fmt(o.submittedAt)}` : ""}
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <StatusBadge status={o.status} />
                    {String(o.displayStatus) !== String(o.status) ? <StatusBadge status={o.displayStatus} /> : null}
                    {o.pauseReason ? <span className="text-xs text-muted-foreground">{t(`mkt.pause_reason.${o.pauseReason}`)}</span> : null}
                </div>
            </CardContent>
        </Card>
    );
};

const OfferReview: React.FC<{ id: string; canApprove: boolean; onClose: () => void }> = ({ id, canApprove, onClose }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const q = useQuery({ queryKey: mktKeys.offer(id), queryFn: () => mktApi.getOffer(id) });
    const [action, setAction] = useState<Action | null>(null);
    const [error, setError] = useState<string | null>(null);
    const open = (a: Action) => {
        setError(null);
        setAction(a);
    };
    const decide = useMutation({
        mutationFn: ({ a, note }: { a: Action; note: string }) => mktApi.offerDecision(id, a, q.data!.revision, note || null),
        onSuccess: (_r, v) => {
            qc.invalidateQueries({ queryKey: mktKeys.root });
            toast({ title: t(`mkt.offers.done.${v.a}`) });
            setAction(null);
        },
        onError: (err) => setError(handleMktWriteError(err, qc)),
    });
    const o: MarketingOfferDetail | undefined = q.data;
    const actions = o ? offerAdminActions(o) : null;
    const priceProblems = o?.currentProducts?.filter((p) => !p.priceMatchesReference || !p.exists) ?? [];

    return (
        <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
            <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>{t("mkt.offers.review_title")}</DialogTitle>
                </DialogHeader>
                {q.isLoading ? (
                    <Loading />
                ) : q.error ? (
                    <Notice tone="error" text={mktErrorText(q.error)} />
                ) : o ? (
                    <div className="space-y-4" data-testid="offer-review">
                        <div className="flex flex-wrap items-center gap-2">
                            <StatusBadge status={o.status} />
                            {String(o.displayStatus) !== String(o.status) ? <StatusBadge status={o.displayStatus} /> : null}
                            <span className="text-sm text-muted-foreground">
                                {t("mkt.revision")} {o.revision}
                            </span>
                        </div>
                        <div className="grid gap-4 md:grid-cols-[1fr_auto]">
                            <div className="divide-y">
                                <Row label={t("mkt.offers.campaign")}>{pick(o.campaign?.titleAr, o.campaign?.titleEn)}</Row>
                                <Row label={t("mkt.fields.title")}>{pick(o.titleAr, o.titleEn) || "—"}</Row>
                                <Row label={t("mkt.fields.window")}>
                                    {fmt(o.startsAt)} → {fmt(o.endsAt)}
                                </Row>
                                <Row label={t("mkt.offers.store")}>{o.vendorId}</Row>
                                {o.pauseReason ? <Row label={t("mkt.offers.pause_reason")}>{t(`mkt.pause_reason.${o.pauseReason}`)}</Row> : null}
                                {o.reviewNote ? <Row label={t("mkt.offers.review_note")}>{o.reviewNote}</Row> : null}
                            </div>
                            {o.imageUrl ? <img src={o.imageUrl} alt="" className="h-32 w-32 rounded-md border object-cover" /> : null}
                        </div>
                        {o.descriptionAr || o.descriptionEn ? <p className="whitespace-pre-wrap text-sm">{pick(o.descriptionAr, o.descriptionEn)}</p> : null}

                        <div className="overflow-x-auto rounded-md border">
                            <table className="w-full text-sm">
                                <thead className="bg-muted/50 text-muted-foreground">
                                    <tr>
                                        <th className="p-2 text-start">{t("common.product")}</th>
                                        <th className="p-2 text-end">{t("mkt.offers.reference_price")}</th>
                                        <th className="p-2 text-end">{t("mkt.offers.current_price")}</th>
                                        <th className="p-2 text-end">{t("mkt.offers.sale_price")}</th>
                                        <th className="p-2 text-end">{t("mkt.offers.discount")}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {o.items.map((i) => {
                                        const cur = o.currentProducts?.find((p) => p.vendorProductId === i.vendorProductId);
                                        const bad = cur && (!cur.exists || !cur.priceMatchesReference);
                                        return (
                                            <tr key={i.id} className="border-t">
                                                <td className="p-2">{i.productName}</td>
                                                <td className="p-2 text-end">{money(i.referencePrice)}</td>
                                                <td className={`p-2 text-end ${bad ? "font-semibold text-red-600" : ""}`}>
                                                    {cur ? (cur.exists && cur.currentPrice !== null ? money(cur.currentPrice) : t("mkt.offers.product_missing")) : "—"}
                                                </td>
                                                <td className="p-2 text-end font-medium">{money(i.salePrice)}</td>
                                                <td className="p-2 text-end">
                                                    {i.discountPct}%{i.discountType === "FIXED_PRICE" ? ` (${t("mkt.offers.fixed")})` : ""}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                        {o.currentProducts === null ? (
                            <Notice tone="warning" text={t("mkt.offers.catalog_unavailable")} />
                        ) : priceProblems.length ? (
                            <Notice tone="error" text={t("mkt.offers.price_mismatch")} />
                        ) : (
                            <p className="flex items-center gap-1 text-sm text-green-700">
                                <CheckCircle2 className="h-4 w-4" /> {t("mkt.offers.prices_match")}
                            </p>
                        )}

                        {canApprove && actions ? (
                            <div className="flex flex-wrap gap-2">
                                {actions.approve ? (
                                    <Button data-testid="offer-approve" disabled={priceProblems.length > 0 || o.currentProducts === null} onClick={() => open("approve")}>
                                        {t("mkt.offers.approve")}
                                    </Button>
                                ) : null}
                                {actions.reject ? (
                                    <Button variant="destructive" data-testid="offer-reject" onClick={() => open("reject")}>
                                        {t("mkt.offers.reject")}
                                    </Button>
                                ) : null}
                                {actions.pause ? (
                                    <Button variant="outline" onClick={() => open("pause")}>
                                        {t("mkt.offers.pause")}
                                    </Button>
                                ) : null}
                                {actions.resume ? (
                                    <Button variant="outline" onClick={() => open("resume")}>
                                        {t("mkt.offers.resume")}
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}

                        <div className="space-y-2">
                            <p className="font-medium">{t("mkt.history")}</p>
                            <ul className="space-y-1 text-sm">
                                {o.history.map((h) => (
                                    <li key={h.id} className="flex flex-wrap justify-between gap-2 border-b py-1">
                                        <span>
                                            {t(`mkt.offers.actions.${h.action}`, h.action)} · {t("mkt.revision")} {h.revision} · {t(`mkt.actor.${h.actorRole}`, h.actorRole)}
                                            {h.note ? ` — ${h.note}` : ""}
                                        </span>
                                        <span className="text-muted-foreground">{fmt(h.createdAt)}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                        {o.status === OfferStatus.PAUSED && o.pauseReason === "PRICE_CHANGED" ? (
                            <p className="flex items-center gap-1 text-sm text-amber-800">
                                <AlertTriangle className="h-4 w-4" /> {t("mkt.offers.price_changed_hint")}
                            </p>
                        ) : null}
                    </div>
                ) : null}
                {action && o ? (
                    <NoteDialog
                        open
                        title={t(`mkt.offers.confirm.${action}_title`)}
                        body={t(`mkt.offers.confirm.${action}_body`)}
                        confirmLabel={t(`mkt.offers.${action}`)}
                        noteRequired={action === "reject"}
                        destructive={action === "reject"}
                        busy={decide.isPending}
                        error={error}
                        onConfirm={(note) => decide.mutate({ a: action, note })}
                        onClose={() => setAction(null)}
                    />
                ) : null}
            </DialogContent>
        </Dialog>
    );
};
