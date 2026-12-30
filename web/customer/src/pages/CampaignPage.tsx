import { useParams, Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Megaphone, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizedText } from '@city-market/shared';
import { marketingApi, marketingTracker } from '@/services/api/marketingService';
import { ProductCard } from '@/components/shared/ProductCard';
import { Skeleton } from '@/components/ui/Skeleton';
import { Countdown } from '@/features/home/HomeFeed';
import { toVendorProduct, useSeen } from '@/features/home/feedItems';

// A customer-visible campaign with its live offers
export default function CampaignPage() {
  const { campaignId } = useParams<{ campaignId: string }>();
  const { t, i18n } = useTranslation();
  const { data: c, isLoading, error } = useQuery({ queryKey: ['campaign', campaignId], queryFn: () => marketingApi.campaign(campaignId!), enabled: !!campaignId, retry: false });
  const ref = useSeen<HTMLDivElement>(() => c && marketingTracker.impression('CAMPAIGN', c.id, 'CAMPAIGN_PAGE'));

  if (isLoading) return <div className="max-w-7xl mx-auto px-4 py-6"><Skeleton className="h-64 rounded-2xl" /></div>;
  if (error || !c) {
    return (
      <div className="max-w-lg mx-auto px-4 py-24 text-center">
        <Megaphone size={40} className="mx-auto text-text-muted mb-4" />
        <p className="font-bold text-text-primary mb-2">{t('offers.campaign_over')}</p>
        <Link to="/offers" className="text-primary font-semibold underline">{t('offers.see_all_offers')}</Link>
      </div>
    );
  }
  const lang = i18n.language;
  const terms = localizedText(c.terms, lang);
  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6" ref={ref}>
      <div className="relative overflow-hidden rounded-2xl shadow-card bg-white">
        {c.bannerImageUrl ? <img src={c.bannerImageUrl} alt="" className="w-full aspect-[16/6] object-cover" /> : <div className="w-full aspect-[16/6] bg-hero-gradient" />}
        <div className="absolute top-3 start-3 flex gap-2">
          {c.offerKind === 'FLASH' && (
            <span className="inline-flex items-center gap-1 text-xs font-bold text-white bg-accent rounded-full px-2 py-0.5">
              <Zap size={12} /> {t('offers.flash')}
            </span>
          )}
          <Countdown endsAt={c.endsAt} />
        </div>
        <div className="p-5">
          <h1 className="text-2xl font-black text-text-primary">{localizedText(c.title, lang)}</h1>
          {localizedText(c.description, lang) && <p className="text-text-muted mt-1">{localizedText(c.description, lang)}</p>}
        </div>
      </div>
      {c.offers.length === 0 ? (
        <p className="text-center py-10 text-text-muted">{t('offers.none')}</p>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
          {c.offers.map((p) => (
            <ProductCard key={p.id} product={toVendorProduct(p)} showVendor />
          ))}
        </div>
      )}
      {terms && (
        <details className="bg-white rounded-2xl shadow-card p-4 text-sm">
          <summary className="font-semibold cursor-pointer">{t('offers.terms')}</summary>
          <p className="whitespace-pre-wrap text-text-muted pt-2">{terms}</p>
        </details>
      )}
    </div>
  );
}
