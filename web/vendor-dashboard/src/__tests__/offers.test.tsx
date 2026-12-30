/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CampaignOfferKind, OfferDiscountType, OfferDisplayStatus, OfferPauseReason, OfferStatus } from "@city-market/shared";
import i18n from "@/i18n";

// MEM Phase 2 / Phase D: offers in the vendor dashboard (rules are tested in @city-market/shared
// and marketing-service; here: what the store sees and what it sends).

const api = vi.hoisted(() => ({
  listCampaigns: vi.fn(),
  getCampaign: vi.fn(),
  listOffers: vi.fn(),
  getOffer: vi.fn(),
  createOffer: vi.fn(),
  updateOffer: vi.fn(),
  offerAction: vi.fn(),
  previewOffer: vi.fn(),
  uploadOfferImage: vi.fn(),
}));
vi.mock("@/services/api/marketing.service", () => ({ merchantMarketing: api }));
vi.mock("@/services/api/product.service", () => ({
  productService: {
    getVendorProducts: vi.fn(async () => ({
      data: [
        { id: "p-milk", vendorId: "v1", name: "Milk 1L", price: 50, measurementType: "UNIT", globalCategoryId: "cat-dairy", isAvailable: true },
        { id: "p-beef", vendorId: "v1", name: "Beef", price: 400, measurementType: "WEIGHT", globalCategoryId: "cat-meat", isAvailable: true },
      ],
      total: 2,
    })),
  },
}));
vi.mock("@/components/AuthProvider", () => ({ useAuth: () => ({ vendor: { id: "v1" } }) }));

import Offers from "@/pages/Offers";

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const campaign = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  titleAr: "رمضان",
  titleEn: "Ramadan deals",
  descriptionAr: null,
  descriptionEn: "Big week",
  instructionsAr: null,
  instructionsEn: null,
  termsAr: null,
  termsEn: null,
  bannerImageUrl: null,
  offerKind: CampaignOfferKind.STANDARD,
  startsAt: iso(Date.now() - DAY),
  endsAt: iso(Date.now() + 20 * DAY),
  participationDeadline: iso(Date.now() + 10 * DAY),
  minDiscountPct: 10,
  maxDiscountPct: 30,
  maxProductsPerVendor: null,
  eligibleVendorTypes: [],
  eligibleCategoryIds: [],
  submissionBlock: null,
  ...over,
});
const offer = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  campaignId: "c1",
  campaign: { id: "c1", titleAr: "رمضان", titleEn: "Ramadan deals", offerKind: "STANDARD", endsAt: iso(Date.now() + 20 * DAY) },
  vendorId: "v1",
  status: OfferStatus.APPROVED,
  displayStatus: OfferDisplayStatus.ACTIVE,
  revision: 3,
  startsAt: iso(Date.now() - DAY),
  endsAt: iso(Date.now() + 5 * DAY),
  titleAr: null,
  titleEn: "Milk week",
  descriptionAr: null,
  descriptionEn: null,
  imageKey: null,
  imageUrl: null,
  pauseReason: null,
  reviewNote: null,
  reviewedAt: null,
  submittedAt: iso(Date.now() - 2 * DAY),
  updatedAt: iso(Date.now()),
  items: [
    { id: "i1", vendorProductId: "p-milk", productName: "Milk 1L", globalCategoryId: null, measurementType: "UNIT", discountType: OfferDiscountType.PERCENTAGE, discountValue: 20, referencePrice: 50, salePrice: 40, discountPct: 20 },
  ],
  history: [],
  ...over,
});

const renderAt = (path: string) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/offers" element={<Offers />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

beforeAll(async () => {
  await i18n.changeLanguage("en");
  // Radix (dialog, tabs) measures elements
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});
beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.listCampaigns.mockResolvedValue([campaign()]);
  api.listOffers.mockResolvedValue({ total: 0, items: [] });
});
afterEach(cleanup);

describe("vendor offers", () => {
  test("open campaigns: rules shown; a campaign the store can't join says why", async () => {
    api.listCampaigns.mockResolvedValue([campaign(), campaign({ id: "c2", titleEn: "Closed one", submissionBlock: "participation_deadline_passed" })]);
    renderAt("/offers?tab=campaigns");
    const cards = await screen.findAllByTestId("campaign-card");
    expect(within(cards[0]).getByText("10% to 30% off")).toBeTruthy();
    expect((within(cards[0]).getByRole("button", { name: /Create offer/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(cards[1]).getByText("The deadline to join has passed.")).toBeTruthy();
    expect((within(cards[1]).getByRole("button", { name: /Create offer/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("create: pick a product, see the offer price, submit for review", async () => {
    api.createOffer.mockImplementation(async (input: any) => offer({ status: OfferStatus.PENDING_REVIEW, displayStatus: OfferDisplayStatus.PENDING_REVIEW, items: offer().items, campaignId: input.campaignId }));
    api.getOffer.mockResolvedValue(offer({ status: OfferStatus.PENDING_REVIEW, displayStatus: OfferDisplayStatus.PENDING_REVIEW }));
    renderAt("/offers?tab=campaigns");
    fireEvent.click(await screen.findByRole("button", { name: /Create offer/ }));
    const submit = await screen.findByRole("button", { name: /Submit for review/ });
    expect((submit as HTMLButtonElement).disabled).toBe(true); // no products yet
    fireEvent.click(await screen.findByRole("button", { name: /Milk 1L/ }));
    const line = screen.getByTestId("offer-line");
    fireEvent.change(within(line).getByLabelText("Value"), { target: { value: "20" } });
    expect(within(line).getByTestId("offer-line-preview").textContent).toContain("40.00");
    expect(within(line).getByTestId("offer-line-preview").textContent).toContain("−20%");
    fireEvent.change(screen.getByLabelText("Title (English, optional)"), { target: { value: "Milk week" } });
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(api.createOffer).toHaveBeenCalledTimes(1));
    const [input, doSubmit] = api.createOffer.mock.calls[0];
    expect(doSubmit).toBe(true);
    expect(input).toMatchObject({ campaignId: "c1", titleEn: "Milk week", titleAr: null, imageKey: null, items: [{ vendorProductId: "p-milk", discountType: "PERCENTAGE", value: 20 }] });
    expect(Date.parse(input.endsAt)).toBeGreaterThan(Date.parse(input.startsAt));
    // the saved offer opens
    expect(await screen.findByText("The CityMarket team is reviewing this offer. You'll be notified of the decision.")).toBeTruthy();
  });

  test("a discount outside the campaign's range or a price not below the regular one can't be sent", async () => {
    renderAt("/offers?tab=campaigns");
    fireEvent.click(await screen.findByRole("button", { name: /Create offer/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Beef/ }));
    const line = screen.getByTestId("offer-line");
    fireEvent.change(within(line).getByLabelText("Value"), { target: { value: "45" } });
    expect(within(line).getByTestId("offer-line-preview").textContent).toBe("Discount above the campaign's maximum.");
    expect((screen.getByRole("button", { name: /Submit for review/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(line).getByLabelText("Discount type"), { target: { value: "FIXED_PRICE" } });
    fireEvent.change(within(line).getByLabelText("Value"), { target: { value: "400" } });
    expect(within(line).getByTestId("offer-line-preview").textContent).toBe("The offer price must be below the regular price.");
    fireEvent.change(within(line).getByLabelText("Value"), { target: { value: "320" } });
    expect(within(line).getByTestId("offer-line-preview").textContent).toContain("320.00");
    expect((screen.getByRole("button", { name: /Submit for review/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(api.createOffer).not.toHaveBeenCalled();
  });

  test("a live offer: pause and withdraw, no submit; pause sends the revision", async () => {
    let current = offer();
    api.getOffer.mockImplementation(async () => current);
    api.offerAction.mockImplementation(async () => {
      current = offer({ status: OfferStatus.PAUSED, displayStatus: OfferDisplayStatus.PAUSED, pauseReason: OfferPauseReason.VENDOR, revision: 4 });
      return current;
    });
    renderAt("/offers?id=o1");
    const pause = await screen.findByRole("button", { name: /^Pause$/ });
    expect(screen.getByRole("button", { name: /Withdraw/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Submit for review/ })).toBeNull();
    fireEvent.click(pause);
    await waitFor(() => expect(api.offerAction).toHaveBeenCalledWith("o1", "pause", 3));
    expect(await screen.findByRole("button", { name: /Resume/ })).toBeTruthy();
  });

  test("paused because a price changed: explained, no resume, edit and resubmit", async () => {
    api.getOffer.mockResolvedValue(offer({ status: OfferStatus.PAUSED, displayStatus: OfferDisplayStatus.PAUSED, pauseReason: OfferPauseReason.PRICE_CHANGED }));
    renderAt("/offers?id=o1");
    expect(await screen.findByText(/A product's price changed after approval/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Resume/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Edit and resubmit/ })).toBeTruthy();
  });

  test("someone changed the offer meanwhile: says so and reloads", async () => {
    api.getOffer.mockResolvedValue(offer({ status: OfferStatus.DRAFT, displayStatus: OfferDisplayStatus.DRAFT }));
    api.offerAction.mockRejectedValue({ response: { status: 409, data: { message: "revision_conflict" } } });
    renderAt("/offers?id=o1");
    fireEvent.click(await screen.findByRole("button", { name: /Submit for review/ }));
    expect(await screen.findByText(/This offer changed meanwhile/)).toBeTruthy();
    await waitFor(() => expect(api.getOffer.mock.calls.length).toBeGreaterThan(1));
  });

  test("my offers list, Arabic", async () => {
    await i18n.changeLanguage("ar");
    api.listOffers.mockResolvedValue({ total: 1, items: [offer({ status: OfferStatus.REJECTED, displayStatus: OfferDisplayStatus.REJECTED, reviewNote: "الصورة غير واضحة" })] });
    renderAt("/offers");
    const row = await screen.findByTestId("offer-row");
    expect(within(row).getByText("مرفوض")).toBeTruthy();
    expect(within(row).getByText("الصورة غير واضحة")).toBeTruthy();
    expect(within(row).getByText("منتج واحد")).toBeTruthy();
    await i18n.changeLanguage("en");
  });
});
