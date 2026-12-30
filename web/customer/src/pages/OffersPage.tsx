import { useQuery } from '@tanstack/react-query';
import { BadgePercent } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { marketingApi } from '@/services/api/marketingService';
import { ProductCard } from '@/components/shared/ProductCard';
import { Skeleton } from '@/components/ui/Skeleton';
import { toVendorProduct, useSeen } from '@/features/home/feedItems';
import { marketingTracker } from '@/services/api/marketingService';
import type { FeedProduct } from '@city-market/shared';

function OfferTile({ p }: { p: FeedProduct }) {
  const ref = useSeen<HTMLDivElement>(() => p.offer && marketingTracker.impression('OFFER', p.offer.offerId, 'OFFERS_PAGE'));
  return (
    <div ref={ref}>
      <ProductCard product={toVendorProduct(p)} showVendor />
    </div>
  );
}

// Every live offer (approved, in its window, at today's price)
export default function OffersPage() {
  const { t } = useTranslation();
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: ['offers-all'], queryFn: () => marketingApi.offers({ limit: 100 }), staleTime: 60_000 });
  const items = data?.items ?? [];
  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6">
      <h1 className="flex items-center gap-2 text-2xl font-black text-text-primary tracking-tight mb-6">
        <BadgePercent className="text-error" /> {t('offers.title')}
      </h1>
      {isLoading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
          {[...Array(10)].map((_, i) => (
            <Skeleton key={i} className="h-56 rounded-2xl" />
          ))}
        </div>
      ) : isError ? (
        <div className="text-center py-16 text-text-muted">
          {t('offers.load_failed')}{' '}
          <button type="button" className="font-bold text-primary underline" onClick={() => void refetch()}>
            {t('common.retry')}
          </button>
        </div>
      ) : items.length === 0 ? (
        <p className="text-center py-16 text-text-muted">{t('offers.none')}</p>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
          {items.map((p) => (
            <OfferTile key={`${p.id}-${p.offer?.offerId}`} p={p} />
          ))}
        </div>
      )}
    </div>
  );
}
