import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { quoteLineByProduct, type OrderQuote, type OrderQuoteRequest } from '@city-market/shared';
import { OrderService } from '@/services/api/orderService';
import { MeasurementType } from '@/types';
import type { CartItem } from '@/types';

export const quoteItems = (items: CartItem[]): OrderQuoteRequest['items'] =>
  items.map((item) => ({
    vendorProductId: item.id,
    quantity: item.measurementType === MeasurementType.UNIT ? item.quantity : undefined,
    weightGrams: item.measurementType === MeasurementType.WEIGHT ? item.weightGrams : undefined,
  }));

/**
 * The cart priced by order-service (offer prices, subtotal and, with an address, the delivery
 * fee and total). Cart and checkout show these numbers; the order is created with its hash.
 * `address` undefined: no address (cart); null: wait for one (checkout, before it is chosen).
 */
export const useCartQuote = (items: CartItem[], address?: { address: string; latitude?: number; longitude?: number } | null) => {
  const request: OrderQuoteRequest = {
    items: quoteItems(items),
    deliveryAddress: address?.address ?? '-',
    deliveryLatitude: address?.latitude,
    deliveryLongitude: address?.longitude,
  };
  const query = useQuery<OrderQuote>({
    queryKey: ['order-quote', request],
    queryFn: () => OrderService.quote(request),
    enabled: items.length > 0 && address !== null,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: 1,
  });
  return { ...query, lines: quoteLineByProduct(query.data) };
};
