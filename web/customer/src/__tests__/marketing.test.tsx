import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/locales/i18n";
import { useCartStore } from "@/store/cartStore";
import { MeasurementType } from "@/types";

// MEM Phase 2 / Phase E: the admin-managed homepage, offers and quote-priced cart/checkout.

const m = vi.hoisted(() => ({
  home: vi.fn(),
  campaign: vi.fn(),
  offers: vi.fn(),
  lookup: vi.fn(async () => null),
  click: vi.fn(),
  impression: vi.fn(),
  quote: vi.fn(),
  createOrder: vi.fn(),
  addresses: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/services/api/marketingService", () => ({
  marketingApi: { home: m.home, campaign: m.campaign, offers: m.offers },
  marketingTracker: { click: m.click, impression: m.impression, flush: vi.fn() },
  lookupOffer: m.lookup,
}));
vi.mock("@/services/api/orderService", () => ({ OrderService: { quote: m.quote, createOrder: m.createOrder } }));
vi.mock("@/services/api/userService", () => ({
  UserService: { getAddresses: m.addresses, getProfile: vi.fn(async () => ({ hasPenalty: false })) },
}));
vi.mock("@/services/api/catalogService", () => ({
  CatalogService: { getGlobalCategories: vi.fn(async () => [{ id: "g1", name: "Legacy Veg" }]), searchVendorProducts: vi.fn(async () => ({ items: [] })) },
}));
vi.mock("@/services/api/vendorService", () => ({ VendorService: { getVendors: vi.fn(async () => []) } }));
vi.mock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: m.toastError, success: vi.fn() }) }));

import HomePage from "@/pages/HomePage";
import CartPage from "@/pages/CartPage";
import CheckoutPage from "@/pages/CheckoutPage";

const ENDS = new Date(Date.now() + 3 * 3600_000).toISOString();
const section = (over: Record<string, unknown>) => ({
  id: "s",
  enabled: true,
  title: null,
  style: "CAROUSEL",
  limit: 10,
  source: { mode: "NONE" },
  visibility: {},
  showSeeAll: false,
  items: [],
  ...over,
});
const product = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  vendorId: "v1",
  name: "Mango",
  imageUrl: null,
  price: 10,
  isAvailable: true,
  measurementType: "UNIT",
  globalCategoryId: null,
  offer: { offerId: "o1", campaignId: "c1", salePrice: 8, discountPct: 20, endsAt: ENDS },
  shopName: "Fresh",
  ...over,
});
const ad = { id: "a1", placementKey: "CUSTOMER_HOME_HERO", source: "HOUSE", vendorId: null, campaignId: "c1", title: { ar: "عرض", en: "Summer deals" }, subtitle: null, imageUrl: "https://img.test/a.webp", imageWidth: 1600, imageHeight: 900, destination: { type: "CAMPAIGN", ref: "c1" }, sponsored: false };

const renderAt = (path: string, element: React.ReactNode, extra?: React.ReactNode) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={path} element={element} />
          <Route path="/campaigns/:id" element={<p>campaign page</p>} />
          <Route path="/orders" element={<p>orders page</p>} />
          {extra}
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

const quote = (over: Record<string, unknown> = {}) => ({
  quoteHash: "h1",
  subtotal: 16,
  offerDiscountAmount: 4,
  deliveryFee: 5,
  totalAmount: 21,
  offersUnavailable: false,
  vendors: [{ vendorId: "v1", subtotal: 16, offerDiscountAmount: 4, items: [{ vendorProductId: "p1", productName: "Mango", quantity: 2, weightGrams: null, unitPrice: 8, originalUnitPrice: 10, offerId: "o1", totalPrice: 16 }] }],
  ...over,
});

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  m.addresses.mockResolvedValue([{ id: "ad1", label: "Home", address: "1 Nile St", latitude: 30, longitude: 31, isDefault: true }]);
  useCartStore.setState({ items: [{ id: "p1", name: "Mango", price: 10, quantity: 2, vendorId: "v1", measurementType: MeasurementType.UNIT }] });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("homepage feed", () => {
  test("renders the sections in order near the default address; empty and unknown ones are skipped; ad clicks are tracked and open the destination", async () => {
    m.home.mockResolvedValue({
      layoutVersion: 3,
      sections: [
        section({ id: "s0", type: "SEARCH" }),
        section({ id: "s1", type: "BANNER_CAROUSEL", items: [ad] }),
        section({ id: "s2", type: "STORES", items: [] }),
        section({ id: "s3", type: "FUTURE_TYPE", items: [{ id: "x" }] }),
        section({ id: "s4", type: "OFFERS", title: { ar: "عروض", en: "Hot offers" }, showSeeAll: true, source: { mode: "ALL" }, items: [product()] }),
      ],
    });
    renderAt("/", <HomePage />);
    expect(await screen.findByText("Hot offers")).toBeTruthy();
    expect(m.home).toHaveBeenCalledWith({ lat: 30, lng: 31 });
    const types = [...document.querySelectorAll("[data-section-type]")].map((e) => e.getAttribute("data-section-type"));
    expect(types).toEqual(["BANNER_CAROUSEL", "OFFERS"]);
    // the offer price, the regular one struck through
    expect(screen.getAllByTestId("offer-price")[0].textContent).toMatch(/8.*10/);
    expect(m.lookup).not.toHaveBeenCalled(); // the feed already says which offer applies
    expect(screen.queryByText("Legacy Veg")).toBeNull();
    fireEvent.click(screen.getByTestId("feed-ad"));
    expect(m.click).toHaveBeenCalledWith("AD", "a1", "CUSTOMER_HOME_HERO");
    expect(await screen.findByText("campaign page")).toBeTruthy();
  });

  test("categories: chips when the admin picks that style, compact tiles otherwise", async () => {
    const cats = [{ id: "g1", name: "Vegetables", iconUrl: null, color: null }, { id: "g2", name: "Bakery", iconUrl: null, color: null }];
    m.home.mockResolvedValue({ layoutVersion: 1, sections: [section({ id: "c1", type: "CATEGORIES", style: "CHIPS", items: cats })] });
    renderAt("/", <HomePage />);
    expect(await screen.findByTestId("category-chips")).toBeTruthy();
    expect(screen.getByText("Bakery")).toBeTruthy();
    cleanup();
    m.home.mockResolvedValue({ layoutVersion: 1, sections: [section({ id: "c1", type: "CATEGORIES", style: "CAROUSEL", items: cats })] });
    renderAt("/", <HomePage />);
    expect(await screen.findByText("Vegetables")).toBeTruthy();
    expect(screen.queryByTestId("category-chips")).toBeNull();
  });

  test("falls back to the built-in homepage when the feed can't be loaded", async () => {
    m.home.mockRejectedValue(new Error("down"));
    renderAt("/", <HomePage />);
    expect(await screen.findByText("Legacy Veg", {}, { timeout: 4000 })).toBeTruthy(); // after the one retry
    expect(screen.queryByTestId("home-feed")).toBeNull();
  });
});

describe("cart and checkout priced by order-service", () => {
  test("cart shows the quoted offer prices and the savings", async () => {
    m.quote.mockResolvedValue(quote({ deliveryFee: 0, totalAmount: 16 }));
    renderAt("/cart", <CartPage />);
    expect(await screen.findByTestId("cart-savings")).toBeTruthy();
    expect(screen.getByTestId("cart-savings").textContent).toContain("4");
    expect(m.quote.mock.calls[0][0].items).toEqual([{ vendorProductId: "p1", quantity: 2, weightGrams: undefined }]);
  });

  test("checkout orders with the quote's hash; when prices changed it quotes again and says so", async () => {
    m.quote.mockResolvedValueOnce(quote()).mockResolvedValue(quote({ quoteHash: "h2", subtotal: 20, offerDiscountAmount: 0, totalAmount: 25 }));
    m.createOrder.mockRejectedValueOnce({ response: { status: 409, data: { message: "prices_changed" } } }).mockResolvedValue({ id: "ord1" });
    renderAt("/checkout", <CheckoutPage />);
    await waitFor(() => expect(screen.getByTestId("checkout-total").textContent).toContain("21"));
    expect(m.quote.mock.calls[0][0]).toMatchObject({ deliveryAddress: "1 Nile St", deliveryLatitude: 30, deliveryLongitude: 31 });
    const confirm = screen.getByText(i18n.t("checkout.confirm_order")).closest("button")!;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(m.toastError).toHaveBeenCalledWith(i18n.t("offers.prices_changed")));
    expect(m.createOrder.mock.calls[0][0]).toMatchObject({ quoteHash: "h1", deliveryAddress: "1 Nile St" });
    await waitFor(() => expect(screen.getByTestId("checkout-total").textContent).toContain("25"));
    expect(useCartStore.getState().items).toHaveLength(1); // the cart is kept
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    expect(await screen.findByText("orders page")).toBeTruthy();
    expect(m.createOrder.mock.calls[1][0].quoteHash).toBe("h2");
  });
});
