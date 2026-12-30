import { useQuery } from '@tanstack/react-query';
import type { FeedOffer } from '@city-market/shared';
import { lookupOffer } from '@/services/api/marketingService';

/** The live offer of a product shown outside the feed (batched lookups); null = none. */
export const useOfferBadge = (productId: string | null) =>
  useQuery<FeedOffer | null>({
    queryKey: ['offer-badge', productId],
    queryFn: () => lookupOffer(productId!),
    enabled: !!productId,
    staleTime: 60_000,
  }).data ?? null;
