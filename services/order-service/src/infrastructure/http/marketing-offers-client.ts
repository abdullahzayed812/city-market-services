import { Logger } from "@city-market/shared/node";

/** An approved offer's line for one store product, as marketing-service serves it now. */
export interface OfferLine {
  vendorProductId: string;
  offerId: string;
  offerRevision: number;
  vendorId: string;
  referencePrice: number;
  salePrice: number;
  discountPct: number;
  endsAt: string;
}

export interface OffersPort {
  /** Servable offer lines by product id. Throws when marketing-service can't answer. */
  effective(vendorProductIds: string[]): Promise<Map<string, OfferLine>>;
}

const MAX_IDS_PER_CALL = 200;

// marketing-service POST /internal/offers/effective (service scope "order"). Data only: the
// caller checks each line against the product's current price and prices the order itself.
export class MarketingOffersClient implements OffersPort {
  private readonly url: string;

  constructor(
    baseUrl: string,
    private readonly tokens: { getServiceToken(): Promise<string>; invalidate?(token?: string): void },
    private readonly timeoutMs = 1500,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.url = `${baseUrl.replace(/\/+$/, "")}/internal/offers/effective`;
  }

  async effective(vendorProductIds: string[]): Promise<Map<string, OfferLine>> {
    const ids = Array.from(new Set(vendorProductIds));
    const out = new Map<string, OfferLine>();
    for (let i = 0; i < ids.length; i += MAX_IDS_PER_CALL) {
      for (const line of await this.call(ids.slice(i, i + MAX_IDS_PER_CALL))) out.set(line.vendorProductId, line);
    }
    return out;
  }

  private async call(ids: string[], retried = false): Promise<OfferLine[]> {
    const token = await this.tokens.getServiceToken();
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ vendorProductIds: ids }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 401 && !retried && this.tokens.invalidate) {
      this.tokens.invalidate(token);
      return this.call(ids, true);
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`offers_http_${res.status}`);
    const body: any = await res.json();
    const items = body?.data?.items;
    if (body?.success !== true || !Array.isArray(items)) throw new Error("offers_unexpected_response");
    return items.filter(isOfferLine);
  }
}

const isOfferLine = (x: any): x is OfferLine => {
  const ok =
    x &&
    typeof x.vendorProductId === "string" &&
    typeof x.offerId === "string" &&
    Number.isInteger(x.offerRevision) &&
    typeof x.vendorId === "string" &&
    Number.isFinite(x.referencePrice) &&
    Number.isFinite(x.salePrice) &&
    typeof x.endsAt === "string";
  if (!ok) Logger.warn("[offers] ignoring a malformed offer line", { line: x });
  return !!ok;
};
