import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Search, Send, Save, Trash2 } from "lucide-react";
import {
  MARKETING_LIMITS,
  MeasurementType,
  OfferDiscountType,
  OfferStatus,
  isMarketingConflict,
  maxOfferWindowMs,
  offerWindowProblem,
  previewOfferLine,
  type MerchantCampaign,
  type MerchantOffer,
  type MerchantOfferInput,
  type VendorProduct,
} from "@city-market/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/components/AuthProvider";
import { productService } from "@/services/api/product.service";
import { merchantMarketing } from "@/services/api/marketing.service";
import { OfferImagePicker } from "./OfferImagePicker";
import { fromLocalInput, money, offerKeys, pickLang, toLocalInput, useOfferErrorText } from "./offers";

interface Line {
  vendorProductId: string;
  discountType: OfferDiscountType;
  value: string;
}

const PRODUCTS_PAGE = 500;
const textOrNull = (s: string) => (s.trim() ? s.trim() : null);

const defaultWindow = (c: MerchantCampaign, now: number) => {
  // From the next quarter hour (or the campaign start), as long as the campaign and its kind allow
  const start = Math.max(Math.ceil((now + 5 * 60_000) / 900_000) * 900_000, Date.parse(c.startsAt));
  const end = Math.min(Date.parse(c.endsAt), start + maxOfferWindowMs(c.offerKind));
  return { start, end };
};

const Field: React.FC<{ id: string; label: string; children: React.ReactNode }> = ({ id, label, children }) => (
  <div className="space-y-1">
    <Label htmlFor={id}>{label}</Label>
    {children}
  </div>
);

// Create or edit an offer in an open campaign: products of this store with a percentage off or a
// promotional price each, priced from today's prices. Every rule is checked again by the server.
export const OfferEditorDialog: React.FC<{
  campaign: MerchantCampaign;
  existing?: MerchantOffer | null;
  onClose: () => void;
  onSaved: (offer: MerchantOffer) => void;
}> = ({ campaign, existing, onClose, onSaved }) => {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const { vendor } = useAuth();
  const queryClient = useQueryClient();
  const errorText = useOfferErrorText();

  const [initialWindow] = useState(() => defaultWindow(campaign, Date.now()));
  const [startsAt, setStartsAt] = useState(toLocalInput(existing ? Date.parse(existing.startsAt) : initialWindow.start));
  const [endsAt, setEndsAt] = useState(toLocalInput(existing ? Date.parse(existing.endsAt) : initialWindow.end));
  const [titleAr, setTitleAr] = useState(existing?.titleAr ?? "");
  const [titleEn, setTitleEn] = useState(existing?.titleEn ?? "");
  const [descriptionAr, setDescriptionAr] = useState(existing?.descriptionAr ?? "");
  const [descriptionEn, setDescriptionEn] = useState(existing?.descriptionEn ?? "");
  const [image, setImage] = useState<{ key: string; url: string | null } | null>(existing?.imageKey ? { key: existing.imageKey, url: existing.imageUrl } : null);
  const [imageBusy, setImageBusy] = useState(false);
  const [lines, setLines] = useState<Line[]>(
    existing?.items.map((i) => ({ vendorProductId: i.vendorProductId, discountType: i.discountType, value: String(i.discountValue) })) ?? [],
  );
  const [search, setSearch] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);

  const products = useQuery({
    queryKey: offerKeys.products(vendor?.id ?? ""),
    queryFn: async () => (await productService.getVendorProducts(vendor!.id, 1, PRODUCTS_PAGE))?.data ?? [],
    enabled: !!vendor?.id,
  });
  const byId = useMemo(() => new Map((products.data ?? []).map((p) => [p.id.toLowerCase(), p])), [products.data]);
  const categories = campaign.eligibleCategoryIds.map((c) => c.toLowerCase());
  const eligible = (p: VendorProduct) => categories.length === 0 || (!!p.globalCategoryId && categories.includes(p.globalCategoryId.toLowerCase()));
  const chosen = new Set(lines.map((l) => l.vendorProductId.toLowerCase()));
  const maxLines = Math.min(MARKETING_LIMITS.maxItemsPerOffer, campaign.maxProductsPerVendor ?? MARKETING_LIMITS.maxItemsPerOffer);
  const candidates = (products.data ?? [])
    .filter((p) => eligible(p) && !chosen.has(p.id.toLowerCase()))
    .filter((p) => !search.trim() || p.name.toLowerCase().includes(search.trim().toLowerCase()))
    .slice(0, 30);

  const priced = lines.map((l) => {
    const p = byId.get(l.vendorProductId.toLowerCase());
    if (!p) return { line: l, product: null, preview: null };
    const value = Number(l.value);
    return { line: l, product: p, preview: previewOfferLine(Number(p.price), { discountType: l.discountType, value }, campaign) };
  });
  const windowProblem = offerWindowProblem(fromLocalInput(startsAt), fromLocalInput(endsAt), campaign);
  const lineProblems = priced.some((x) => !x.product || !x.preview?.ok);
  const blocked = lines.length === 0 || lines.length > maxLines || !!windowProblem || lineProblems || imageBusy || products.isLoading;
  const live = existing && (existing.status === OfferStatus.APPROVED || existing.status === OfferStatus.PAUSED);

  const save = useMutation({
    mutationFn: (submit: boolean) => {
      const input: MerchantOfferInput = {
        campaignId: campaign.id,
        startsAt: new Date(fromLocalInput(startsAt)).toISOString(),
        endsAt: new Date(fromLocalInput(endsAt)).toISOString(),
        titleAr: textOrNull(titleAr),
        titleEn: textOrNull(titleEn),
        descriptionAr: textOrNull(descriptionAr),
        descriptionEn: textOrNull(descriptionEn),
        imageKey: image?.key ?? null,
        items: lines.map((l) => ({ vendorProductId: l.vendorProductId, discountType: l.discountType, value: Number(l.value) })),
      };
      return existing ? merchantMarketing.updateOffer(existing.id, input, existing.revision, submit) : merchantMarketing.createOffer(input, submit);
    },
    onSuccess: (offer, submit) => {
      queryClient.invalidateQueries({ queryKey: offerKeys.root });
      queryClient.setQueryData(offerKeys.offer(offer.id), offer);
      toast.success(t(submit ? "offers.submitted" : "offers.saved"));
      onSaved(offer);
    },
    onError: (err) => {
      if (isMarketingConflict(err)) {
        queryClient.invalidateQueries({ queryKey: offerKeys.root });
        setServerError(t("offers.errors.revision_conflict"));
        return;
      }
      setServerError(errorText(err));
    },
  });

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const add = (p: VendorProduct) => {
    if (lines.length >= maxLines) return;
    setLines((ls) => [...ls, { vendorProductId: p.id, discountType: OfferDiscountType.PERCENTAGE, value: String(Math.max(campaign.minDiscountPct, 10)) }]);
    setSearch("");
  };
  const unitLabel = (p: VendorProduct) => (p.measurementType === MeasurementType.WEIGHT ? t("offers.per_kg") : t("offers.per_unit"));
  const busy = save.isPending;

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-[820px]">
        <DialogHeader>
          <DialogTitle>{existing ? t("offers.edit_title") : t("offers.new_title")}</DialogTitle>
        </DialogHeader>

        <div className="space-y-5">
          <div className="rounded-md border bg-muted/40 p-3 text-sm">
            <div className="font-medium">{pickLang(lang, campaign.titleAr, campaign.titleEn)}</div>
            <div className="text-muted-foreground">
              {t("offers.campaign_rules", {
                min: campaign.minDiscountPct,
                max: Math.min(campaign.maxDiscountPct, MARKETING_LIMITS.maxDiscountPct),
                days: Math.round(maxOfferWindowMs(campaign.offerKind) / 86_400_000) || 1,
              })}
              {campaign.offerKind === "FLASH" && ` · ${t("offers.flash_rule")}`}
              {campaign.maxProductsPerVendor !== null && ` · ${t("offers.product_limit", { n: campaign.maxProductsPerVendor })}`}
            </div>
          </div>

          {live && (
            <p className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {t("offers.edit_live_warning")}
            </p>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="offer-start" label={t("offers.fields.starts_at")}>
              <Input id="offer-start" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
            </Field>
            <Field id="offer-end" label={t("offers.fields.ends_at")}>
              <Input id="offer-end" type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
            </Field>
            {windowProblem && (
              <p className="text-sm text-destructive sm:col-span-2" role="alert">
                {t(`offers.errors.${windowProblem}`)}
              </p>
            )}
          </div>

          <div className="space-y-2">
            <div className="text-sm font-semibold">
              {t("offers.products")} ({lines.length}/{maxLines})
            </div>
            {priced.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("offers.no_products_yet")}</p>
            ) : (
              <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/50 text-xs text-muted-foreground">
                    <tr>
                      <th className="p-2 text-start">{t("offers.fields.product")}</th>
                      <th className="p-2 text-start">{t("offers.fields.regular_price")}</th>
                      <th className="p-2 text-start">{t("offers.fields.discount")}</th>
                      <th className="p-2 text-start">{t("offers.fields.sale_price")}</th>
                      <th className="p-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {priced.map(({ line, product, preview }, i) => (
                      <tr key={line.vendorProductId} className="border-t align-top" data-testid="offer-line">
                        <td className="p-2">{product?.name ?? existing?.items.find((x) => x.vendorProductId === line.vendorProductId)?.productName ?? "—"}</td>
                        <td className="whitespace-nowrap p-2">
                          {product ? (
                            <>
                              {money(Number(product.price), lang)} <span className="text-xs text-muted-foreground">{unitLabel(product)}</span>
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="p-2">
                          <div className="flex gap-1">
                            <select
                              aria-label={t("offers.fields.discount_type")}
                              className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                              value={line.discountType}
                              onChange={(e) => setLine(i, { discountType: e.target.value as OfferDiscountType })}
                            >
                              <option value={OfferDiscountType.PERCENTAGE}>{t("offers.discount_type.PERCENTAGE")}</option>
                              <option value={OfferDiscountType.FIXED_PRICE}>{t("offers.discount_type.FIXED_PRICE")}</option>
                            </select>
                            <Input
                              aria-label={t("offers.fields.value")}
                              className="h-9 w-24"
                              type="number"
                              min="0.01"
                              step="0.01"
                              value={line.value}
                              onChange={(e) => setLine(i, { value: e.target.value })}
                            />
                          </div>
                        </td>
                        <td className="whitespace-nowrap p-2" data-testid="offer-line-preview">
                          {!product ? (
                            <span className="text-destructive">{t("offers.errors.offer_product_not_found")}</span>
                          ) : preview?.ok ? (
                            <>
                              <span className="font-semibold">{money(preview.salePrice, lang)}</span>{" "}
                              <span className="text-xs text-green-700">−{preview.discountPct}%</span>
                            </>
                          ) : (
                            <span className="text-destructive">{t(`offers.errors.${preview?.error}`, { defaultValue: t("offers.errors.generic") })}</span>
                          )}
                        </td>
                        <td className="p-2 text-end">
                          <Button type="button" variant="ghost" size="icon" aria-label={t("offers.remove_product")} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {lines.length < maxLines && (
              <div className="space-y-1 rounded-md border p-2">
                <div className="relative">
                  <Search className="absolute start-2 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input className="ps-8" placeholder={t("offers.search_products")} value={search} onChange={(e) => setSearch(e.target.value)} />
                </div>
                {products.isLoading ? (
                  <p className="p-2 text-sm text-muted-foreground">{t("common.loading")}</p>
                ) : products.error ? (
                  <p className="p-2 text-sm text-destructive">{errorText(products.error)}</p>
                ) : candidates.length === 0 ? (
                  <p className="p-2 text-sm text-muted-foreground">{categories.length > 0 ? t("offers.no_eligible_products") : t("offers.no_products_found")}</p>
                ) : (
                  <ul className="max-h-48 overflow-y-auto">
                    {candidates.map((p) => (
                      <li key={p.id}>
                        <button type="button" className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-start text-sm hover:bg-muted" onClick={() => add(p)}>
                          <span className="truncate">
                            {p.name}
                            {!p.isAvailable && <span className="ms-2 text-xs text-amber-700">{t("offers.unavailable")}</span>}
                          </span>
                          <span className="whitespace-nowrap text-xs text-muted-foreground">
                            {money(Number(p.price), lang)} {unitLabel(p)}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {categories.length > 0 && <p className="px-2 text-xs text-muted-foreground">{t("offers.categories_limited")}</p>}
              </div>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="offer-title-ar" label={t("offers.fields.title_ar")}>
              <Input id="offer-title-ar" dir="rtl" maxLength={150} value={titleAr} onChange={(e) => setTitleAr(e.target.value)} />
            </Field>
            <Field id="offer-title-en" label={t("offers.fields.title_en")}>
              <Input id="offer-title-en" dir="ltr" maxLength={150} value={titleEn} onChange={(e) => setTitleEn(e.target.value)} />
            </Field>
            <Field id="offer-desc-ar" label={t("offers.fields.description_ar")}>
              <textarea
                id="offer-desc-ar"
                dir="rtl"
                rows={2}
                maxLength={1000}
                className="w-full rounded-md border border-input bg-background p-2 text-sm"
                value={descriptionAr}
                onChange={(e) => setDescriptionAr(e.target.value)}
              />
            </Field>
            <Field id="offer-desc-en" label={t("offers.fields.description_en")}>
              <textarea
                id="offer-desc-en"
                dir="ltr"
                rows={2}
                maxLength={1000}
                className="w-full rounded-md border border-input bg-background p-2 text-sm"
                value={descriptionEn}
                onChange={(e) => setDescriptionEn(e.target.value)}
              />
            </Field>
          </div>

          <div className="space-y-1">
            <div className="text-sm font-semibold">{t("offers.fields.image")}</div>
            <OfferImagePicker value={image} onChange={setImage} onBusyChange={setImageBusy} disabled={busy} />
          </div>

          <p className="text-xs text-muted-foreground">{t("offers.funding_note")}</p>

          {serverError && (
            <p className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-900" role="alert">
              {serverError}
            </p>
          )}

          <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t("common.cancel")}
            </Button>
            <Button variant="outline" disabled={blocked || busy} onClick={() => {
                setServerError(null);
                save.mutate(false);
              }}>
              {busy && save.variables === false ? <Loader2 className="me-1 h-4 w-4 animate-spin" /> : <Save className="me-1 h-4 w-4" />}
              {t("offers.save_draft")}
            </Button>
            <Button disabled={blocked || busy} onClick={() => {
                setServerError(null);
                save.mutate(true);
              }}>
              {busy && save.variables === true ? <Loader2 className="me-1 h-4 w-4 animate-spin" /> : <Send className="me-1 h-4 w-4" />}
              {t("offers.submit_for_review")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
