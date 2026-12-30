import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, BadgePercent, CalendarClock, History, ImageOff, Loader2, MessageSquareWarning, Pause, Pencil, Play, Plus, Send, Undo2, Zap } from "lucide-react";
import {
  OfferDisplayStatus,
  OfferPauseReason,
  OfferStatus,
  isMarketingConflict,
  offerMerchantActions,
  type MarketingOffer,
  type MerchantCampaign,
  type MerchantOffer,
} from "@city-market/shared";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Pagination } from "@/components/ui/pagination";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { merchantMarketing } from "@/services/api/marketing.service";
import { OfferEditorDialog } from "@/features/offers/OfferEditorDialog";
import { OFFER_BADGE, fmtDateTime, money, offerKeys, pickLang, useOfferErrorText } from "@/features/offers/offers";

const PAGE_SIZE = 20;
const FILTERS: Array<{ key: string; statuses?: OfferStatus[] }> = [
  { key: "ALL" },
  { key: "DRAFT", statuses: [OfferStatus.DRAFT] },
  { key: "PENDING_REVIEW", statuses: [OfferStatus.PENDING_REVIEW] },
  { key: "APPROVED", statuses: [OfferStatus.APPROVED] },
  { key: "PAUSED", statuses: [OfferStatus.PAUSED] },
  { key: "REJECTED", statuses: [OfferStatus.REJECTED] },
  { key: "WITHDRAWN", statuses: [OfferStatus.WITHDRAWN] },
];

type Editing = { campaign: MerchantCampaign; offer: MerchantOffer | null };

const OfferStatusBadge = ({ o }: { o: Pick<MarketingOffer, "displayStatus"> }) => {
  const { t } = useTranslation();
  return <Badge variant={OFFER_BADGE[o.displayStatus] ?? "secondary"}>{t(`offers.status.${o.displayStatus}`)}</Badge>;
};

const CampaignCard = ({ c, onCreate }: { c: MerchantCampaign; onCreate: () => void }) => {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const description = pickLang(lang, c.descriptionAr, c.descriptionEn);
  const instructions = pickLang(lang, c.instructionsAr, c.instructionsEn);
  const terms = pickLang(lang, c.termsAr, c.termsEn);
  return (
    <li className="overflow-hidden rounded-lg border bg-card" data-testid="campaign-card">
      {c.bannerImageUrl && <img src={c.bannerImageUrl} alt="" className="aspect-[16/9] w-full object-cover" loading="lazy" />}
      <div className="space-y-2 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="me-auto text-lg font-semibold">{pickLang(lang, c.titleAr, c.titleEn)}</h3>
          {c.offerKind === "FLASH" && (
            <Badge variant="outline" className="gap-1">
              <Zap className="h-3 w-3" /> {t("offers.flash")}
            </Badge>
          )}
        </div>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t("offers.campaign.window")}</dt>
          <dd>
            {fmtDateTime(c.startsAt, lang)} → {fmtDateTime(c.endsAt, lang)}
          </dd>
          <dt className="text-muted-foreground">{t("offers.campaign.deadline")}</dt>
          <dd>{fmtDateTime(c.participationDeadline, lang)}</dd>
          <dt className="text-muted-foreground">{t("offers.campaign.discount")}</dt>
          <dd>{t("offers.campaign.discount_range", { min: c.minDiscountPct, max: c.maxDiscountPct })}</dd>
          {c.maxProductsPerVendor !== null && (
            <>
              <dt className="text-muted-foreground">{t("offers.campaign.products")}</dt>
              <dd>{t("offers.product_limit", { n: c.maxProductsPerVendor })}</dd>
            </>
          )}
        </dl>
        {instructions && <p className="whitespace-pre-wrap rounded bg-muted/50 p-2 text-sm">{instructions}</p>}
        {terms && (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">{t("offers.campaign.terms")}</summary>
            <p className="whitespace-pre-wrap pt-1">{terms}</p>
          </details>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          {c.submissionBlock && <span className="me-auto text-sm text-amber-700">{t(`offers.errors.${c.submissionBlock}`)}</span>}
          <Button size="sm" disabled={!!c.submissionBlock} onClick={onCreate}>
            <Plus className="me-1 h-4 w-4" /> {t("offers.create_offer")}
          </Button>
        </div>
      </div>
    </li>
  );
};

const OfferDetail = ({ id }: { id: string }) => {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const queryClient = useQueryClient();
  const errorText = useOfferErrorText();
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { data: o, isLoading, error: loadError } = useQuery({ queryKey: offerKeys.offer(id), queryFn: () => merchantMarketing.getOffer(id) });

  const act = useMutation({
    mutationFn: (action: "submit" | "withdraw" | "pause" | "resume") => merchantMarketing.offerAction(id, action, o!.revision),
    onSuccess: (updated, action) => {
      queryClient.setQueryData(offerKeys.offer(id), updated);
      queryClient.invalidateQueries({ queryKey: offerKeys.root });
      setConfirmWithdraw(false);
      toast.success(t(`offers.done.${action}`));
    },
    onError: (err) => {
      if (isMarketingConflict(err)) queryClient.invalidateQueries({ queryKey: offerKeys.offer(id) });
      setError(isMarketingConflict(err) ? t("offers.errors.revision_conflict") : errorText(err));
    },
  });
  const loadCampaign = useMutation({
    mutationFn: () => merchantMarketing.getCampaign(o!.campaignId),
    onError: (err) => setError(errorText(err)),
  });

  if (isLoading) return <div className="p-6 text-center">{t("common.loading")}</div>;
  if (loadError || !o) return <div className="p-6 text-center text-destructive">{errorText(loadError)}</div>;
  const can = offerMerchantActions(o);
  const busy = act.isPending || loadCampaign.isPending;
  const run = (action: "submit" | "withdraw" | "pause" | "resume") => {
    setError(null);
    act.mutate(action);
  };
  const edit = () => {
    setError(null);
    loadCampaign.mutate();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="me-2 text-lg font-bold">{pickLang(lang, o.titleAr, o.titleEn) || pickLang(lang, o.campaign?.titleAr, o.campaign?.titleEn)}</h3>
        <OfferStatusBadge o={o} />
      </div>
      <p className="text-sm text-muted-foreground">{t(`offers.status_help.${o.displayStatus}`)}</p>

      {o.status === OfferStatus.PAUSED && o.pauseReason && (
        <p className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {t(`offers.pause_reason.${o.pauseReason}`)}
        </p>
      )}
      {o.reviewNote && (o.status === OfferStatus.REJECTED || o.status === OfferStatus.DRAFT || o.status === OfferStatus.PAUSED) && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
          <div className="flex items-center gap-1 text-xs font-semibold">
            <MessageSquareWarning className="h-3.5 w-3.5" /> {t("offers.review_note")}
          </div>
          <p className="whitespace-pre-wrap">{o.reviewNote}</p>
        </div>
      )}

      <div className="flex gap-4">
        {o.imageUrl ? (
          <img src={o.imageUrl} alt="" className="h-28 w-28 shrink-0 rounded-lg border object-cover" />
        ) : (
          <div className="flex h-28 w-28 shrink-0 items-center justify-center rounded-lg border border-dashed text-muted-foreground">
            <ImageOff className="h-6 w-6" />
          </div>
        )}
        <dl className="grid grid-cols-[auto_1fr] content-start gap-x-3 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t("offers.campaign.name")}</dt>
          <dd>{pickLang(lang, o.campaign?.titleAr, o.campaign?.titleEn) || "—"}</dd>
          <dt className="text-muted-foreground">{t("offers.campaign.window")}</dt>
          <dd>
            {fmtDateTime(o.startsAt, lang)} → {fmtDateTime(o.endsAt, lang)}
          </dd>
          <dt className="text-muted-foreground">{t("offers.submitted_at")}</dt>
          <dd>{fmtDateTime(o.submittedAt, lang)}</dd>
          {pickLang(lang, o.descriptionAr, o.descriptionEn) && (
            <>
              <dt className="text-muted-foreground">{t("offers.fields.description")}</dt>
              <dd className="whitespace-pre-wrap">{pickLang(lang, o.descriptionAr, o.descriptionEn)}</dd>
            </>
          )}
        </dl>
      </div>

      <table className="w-full rounded-md border text-sm">
        <thead className="bg-muted/50 text-xs text-muted-foreground">
          <tr>
            <th className="p-2 text-start">{t("offers.fields.product")}</th>
            <th className="p-2 text-start">{t("offers.fields.regular_price")}</th>
            <th className="p-2 text-start">{t("offers.fields.sale_price")}</th>
          </tr>
        </thead>
        <tbody>
          {o.items.map((i) => (
            <tr key={i.id} className="border-t">
              <td className="p-2">{i.productName}</td>
              <td className="p-2 text-muted-foreground line-through">{money(i.referencePrice, lang)}</td>
              <td className="p-2">
                <span className="font-semibold">{money(i.salePrice, lang)}</span> <span className="text-xs text-green-700">−{i.discountPct}%</span>
                {i.measurementType === "WEIGHT" && <span className="ms-1 text-xs text-muted-foreground">{t("offers.per_kg")}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {o.history.length > 0 && (
        <div>
          <div className="mb-1 flex items-center gap-1 text-sm font-semibold">
            <History className="h-4 w-4" /> {t("offers.history")}
          </div>
          <ol className="max-h-40 space-y-1 overflow-y-auto text-sm">
            {o.history.map((h, idx) => (
              <li key={`${h.revision}-${idx}`} className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">{fmtDateTime(h.createdAt, lang)}</span>
                <span className="font-medium">{t(`offers.action.${h.action}`, { defaultValue: h.action })}</span>
                {h.note && <span className="text-muted-foreground">— {h.note}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}

      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}

      {confirmWithdraw ? (
        <div className="flex flex-wrap items-center justify-end gap-2 rounded-lg border p-3">
          <span className="me-auto text-sm">{t("offers.confirm_withdraw")}</span>
          <Button variant="ghost" size="sm" onClick={() => setConfirmWithdraw(false)} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="destructive" size="sm" onClick={() => run("withdraw")} disabled={busy}>
            {act.isPending && <Loader2 className="me-2 h-4 w-4 animate-spin" />}
            {t("offers.withdraw")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
          {can.withdraw && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmWithdraw(true)}>
              <Undo2 className="me-1 h-4 w-4" /> {t("offers.withdraw")}
            </Button>
          )}
          {can.pause && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => run("pause")}>
              <Pause className="me-1 h-4 w-4" /> {t("offers.pause")}
            </Button>
          )}
          {can.resume && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => run("resume")}>
              <Play className="me-1 h-4 w-4" /> {t("offers.resume")}
            </Button>
          )}
          {can.edit && (
            <Button variant={can.submit ? "outline" : "default"} size="sm" disabled={busy} onClick={edit}>
              {loadCampaign.isPending ? <Loader2 className="me-1 h-4 w-4 animate-spin" /> : <Pencil className="me-1 h-4 w-4" />}
              {t(can.needsResubmit || o.status === OfferStatus.REJECTED ? "offers.edit_and_resubmit" : "offers.edit")}
            </Button>
          )}
          {can.submit && (
            <Button size="sm" disabled={busy} onClick={() => run("submit")}>
              <Send className="me-1 h-4 w-4" /> {t("offers.submit_for_review")}
            </Button>
          )}
        </div>
      )}
      {loadCampaign.data && <EditorFromDetail campaign={loadCampaign.data} offer={o} onDone={() => loadCampaign.reset()} />}
    </div>
  );
};

// Editing from the detail dialog: the campaign is read fresh (rules, deadline) right before
const EditorFromDetail = ({ campaign, offer, onDone }: { campaign: MerchantCampaign; offer: MerchantOffer; onDone: () => void }) => (
  <OfferEditorDialog campaign={campaign} existing={offer} onClose={onDone} onSaved={onDone} />
);

const Offers = () => {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const errorText = useOfferErrorText();
  const [searchParams, setSearchParams] = useSearchParams();
  const [filter, setFilter] = useState("ALL");
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<Editing | null>(null);
  const tab = searchParams.get("tab") === "campaigns" ? "campaigns" : "offers";
  const viewId = searchParams.get("id");

  const campaigns = useQuery({ queryKey: offerKeys.campaigns(), queryFn: () => merchantMarketing.listCampaigns() });
  const statuses = FILTERS.find((f) => f.key === filter)?.statuses;
  const offers = useQuery({
    queryKey: offerKeys.offers(filter, page),
    queryFn: () => merchantMarketing.listOffers({ status: statuses, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
    placeholderData: (prev) => prev,
  });
  const rows = offers.data?.items ?? [];

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearchParams(next, { replace: true });
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-3xl font-bold tracking-tight">
          <BadgePercent className="h-7 w-7" /> {t("offers.title")}
        </h1>
        <p className="text-muted-foreground">{t("offers.subtitle")}</p>
      </div>

      <Tabs value={tab} onValueChange={(v) => setParam("tab", v === "offers" ? null : v)}>
        <TabsList>
          <TabsTrigger value="offers">{t("offers.tabs.offers")}</TabsTrigger>
          <TabsTrigger value="campaigns">
            {t("offers.tabs.campaigns")}
            {!!campaigns.data?.length && <span className="ms-1 rounded-full bg-primary px-1.5 text-xs text-primary-foreground">{campaigns.data.length}</span>}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="campaigns" className="pt-4">
          {campaigns.isLoading ? (
            <div className="p-8 text-center">{t("common.loading")}</div>
          ) : campaigns.error ? (
            <div className="p-8 text-center text-destructive">{errorText(campaigns.error)}</div>
          ) : !campaigns.data?.length ? (
            <div className="rounded-lg border bg-card p-10 text-center text-muted-foreground">{t("offers.no_campaigns")}</div>
          ) : (
            <ul className="grid gap-4 md:grid-cols-2">
              {campaigns.data.map((c) => (
                <CampaignCard key={c.id} c={c} onCreate={() => setEditing({ campaign: c, offer: null })} />
              ))}
            </ul>
          )}
        </TabsContent>

        <TabsContent value="offers" className="space-y-4 pt-4">
          <div className="flex flex-wrap gap-2">
            {FILTERS.map((f) => (
              <Button
                key={f.key}
                size="sm"
                variant={filter === f.key ? "default" : "outline"}
                onClick={() => {
                  setFilter(f.key);
                  setPage(1);
                }}
              >
                {f.key === "ALL" ? t("offers.filter_all") : t(`offers.status.${f.key}`)}
              </Button>
            ))}
          </div>
          {offers.isLoading ? (
            <div className="p-8 text-center">{t("common.loading")}</div>
          ) : offers.error ? (
            <div className="p-8 text-center text-destructive">{errorText(offers.error)}</div>
          ) : rows.length === 0 ? (
            <div className="rounded-lg border bg-card p-10 text-center text-muted-foreground">
              {t("offers.empty")}{" "}
              <button type="button" className="text-primary underline" onClick={() => setParam("tab", "campaigns")}>
                {t("offers.see_campaigns")}
              </button>
            </div>
          ) : (
            <ul className="divide-y rounded-lg border bg-card">
              {rows.map((o) => (
                <li key={o.id}>
                  <button type="button" className="flex w-full items-center gap-3 p-3 text-start hover:bg-muted/50" onClick={() => setParam("id", o.id)} data-testid="offer-row">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{pickLang(lang, o.titleAr, o.titleEn) || pickLang(lang, o.campaign?.titleAr, o.campaign?.titleEn)}</div>
                      <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                        <span>{t("offers.items_n", { count: o.items.length })}</span>
                        <span className="flex items-center gap-1">
                          <CalendarClock className="h-3 w-3" /> {fmtDateTime(o.startsAt, lang)} → {fmtDateTime(o.endsAt, lang)}
                        </span>
                      </div>
                      {o.status === OfferStatus.PAUSED && o.pauseReason === OfferPauseReason.PRICE_CHANGED && (
                        <div className="text-xs text-amber-700">{t("offers.pause_reason.PRICE_CHANGED")}</div>
                      )}
                      {o.displayStatus === OfferDisplayStatus.REJECTED && o.reviewNote && <div className="truncate text-xs text-red-700">{o.reviewNote}</div>}
                    </div>
                    <OfferStatusBadge o={o} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <Pagination currentPage={page} totalPages={Math.max(1, Math.ceil((offers.data?.total ?? 0) / PAGE_SIZE))} onPageChange={setPage} className="pt-2" />
        </TabsContent>
      </Tabs>

      <Dialog open={!!viewId} onOpenChange={(open) => !open && setParam("id", null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[680px]">
          <DialogHeader>
            <DialogTitle>{t("offers.detail_title")}</DialogTitle>
          </DialogHeader>
          {viewId && <OfferDetail id={viewId} />}
        </DialogContent>
      </Dialog>

      {editing && (
        <OfferEditorDialog
          campaign={editing.campaign}
          existing={editing.offer}
          onClose={() => setEditing(null)}
          onSaved={(o) => {
            setEditing(null);
            const next = new URLSearchParams(searchParams);
            next.delete("tab");
            next.set("id", o.id);
            setSearchParams(next, { replace: true });
          }}
        />
      )}
    </div>
  );
};

export default Offers;
