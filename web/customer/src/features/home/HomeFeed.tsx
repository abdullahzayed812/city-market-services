import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ChevronRight, Megaphone, Timer, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  HomeSectionStyle,
  HomeSectionType,
  KNOWN_HOME_SECTION_TYPES,
  adTarget,
  localizedText,
  secondsLeft,
  type FeedAd,
  type FeedCampaign,
  type FeedCategory,
  type FeedProduct,
  type FeedSection,
  type FeedStore,
} from '@city-market/shared';
import { ProductCard } from '@/components/shared/ProductCard';
import { VendorCard } from '@/components/shared/VendorCard';
import { getImageUrl } from '@/lib/utils';
import { marketingTracker } from '@/services/api/marketingService';
import { toVendor, toVendorProduct, useSeen } from './feedItems';

// The admin-managed homepage: each section as marketing-service resolved it. Unknown section
// types (from a newer server) are skipped; location header and search are the page's hero.

export function Countdown({ endsAt }: { endsAt: string }) {
  const { t } = useTranslation();
  const [left, setLeft] = useState(() => secondsLeft(endsAt));
  useEffect(() => {
    const id = setInterval(() => setLeft(secondsLeft(endsAt)), 1000);
    return () => clearInterval(id);
  }, [endsAt]);
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    <span className="inline-flex items-center gap-1 text-xs font-bold text-white bg-error rounded-full px-2 py-0.5" aria-label={t('offers.ends_in')}>
      <Timer size={12} /> {h > 48 ? t('offers.days_left', { count: Math.ceil(h / 24) }) : `${pad(h)}:${pad(m)}:${pad(s)}`}
    </span>
  );
}

function FeedHeader({ title, to }: { title: string; to?: string | null }) {
  const { t } = useTranslation();
  if (!title && !to) return null;
  return (
    <div className="flex items-center justify-between mb-4">
      <h2 className="text-lg font-bold text-text-primary tracking-tight">{title}</h2>
      {to && (
        <Link to={to} className="flex items-center gap-1 text-sm font-semibold text-primary hover:text-primary-dark transition-colors">
          {t('common.see_all')} <ChevronRight size={15} className="rtl:rotate-180" />
        </Link>
      )}
    </div>
  );
}

function AdCard({ ad, wide }: { ad: FeedAd; wide?: boolean }) {
  const { i18n, t } = useTranslation();
  const navigate = useNavigate();
  const ref = useSeen<HTMLButtonElement>(() => marketingTracker.impression('AD', ad.id, ad.placementKey));
  const target = adTarget(ad);
  const title = localizedText(ad.title, i18n.language);
  const subtitle = localizedText(ad.subtitle, i18n.language);
  const open = () => {
    marketingTracker.click('AD', ad.id, ad.placementKey);
    if (!target) return;
    if (target.kind === 'url') window.open(target.url, '_blank', 'noopener,noreferrer');
    else if (target.kind === 'campaign') navigate(`/campaigns/${target.id}`);
    else if (target.kind === 'store') navigate(`/store/${target.id}`);
    else if (target.kind === 'product') navigate(`/product/${target.id}`);
    else navigate(`/search?categoryId=${target.id}`);
  };
  return (
    <button
      ref={ref}
      type="button"
      onClick={open}
      disabled={!target}
      className={`relative block overflow-hidden rounded-2xl bg-gray-100 shadow-card text-start flex-shrink-0 snap-start ${wide ? 'w-full aspect-[3/1]' : 'w-[85%] sm:w-[60%] lg:w-[45%] aspect-[16/9]'}`}
      data-testid="feed-ad"
    >
      {ad.imageUrl && <img src={ad.imageUrl} alt={title} className="absolute inset-0 w-full h-full object-cover" loading="lazy" />}
      {(title || subtitle) && (
        <div className="absolute inset-x-0 bottom-0 p-4 bg-gradient-to-t from-black/60 to-transparent">
          {title && <p className="text-white font-black text-lg leading-tight drop-shadow">{title}</p>}
          {subtitle && <p className="text-white/85 text-sm">{subtitle}</p>}
        </div>
      )}
      {ad.sponsored && <span className="absolute top-2 end-2 text-[10px] font-bold bg-white/90 text-text-secondary rounded-full px-2 py-0.5">{t('offers.sponsored')}</span>}
    </button>
  );
}

function OfferItem({ p }: { p: FeedProduct }) {
  const ref = useSeen<HTMLDivElement>(() => p.offer && marketingTracker.impression('OFFER', p.offer.offerId));
  return (
    <div ref={ref} className="h-full">
      <ProductCard product={toVendorProduct(p)} showVendor />
    </div>
  );
}

function FeedProductItem({ p }: { p: FeedProduct }) {
  return p.offer ? <OfferItem p={p} /> : <ProductCard product={toVendorProduct(p)} showVendor />;
}

function ProductRow({ products, style }: { products: FeedProduct[]; style: HomeSectionStyle }) {
  if (style === HomeSectionStyle.CAROUSEL) {
    return (
      <div className="flex gap-3 overflow-x-auto pb-2 -mx-4 px-4 scrollbar-hide snap-x">
        {products.map((p) => (
          <div key={p.id} className="flex-shrink-0 w-44 snap-start">
            <FeedProductItem p={p} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
      {products.map((p) => (
        <FeedProductItem key={p.id} p={p} />
      ))}
    </div>
  );
}

export function CampaignCard({ c, limit }: { c: FeedCampaign; limit?: number }) {
  const { i18n, t } = useTranslation();
  const ref = useSeen<HTMLDivElement>(() => marketingTracker.impression('CAMPAIGN', c.id));
  const title = localizedText(c.title, i18n.language);
  const description = localizedText(c.description, i18n.language);
  return (
    <div ref={ref} className="rounded-2xl bg-white shadow-card overflow-hidden" data-testid="feed-campaign">
      <Link to={`/campaigns/${c.id}`} onClick={() => marketingTracker.click('CAMPAIGN', c.id)} className="block relative">
        {c.bannerImageUrl ? (
          <img src={c.bannerImageUrl} alt={title} className="w-full aspect-[16/6] object-cover" loading="lazy" />
        ) : (
          <div className="w-full aspect-[16/6] bg-hero-gradient flex items-center justify-center">
            <Megaphone size={40} className="text-white/70" />
          </div>
        )}
        <div className="absolute top-3 start-3 flex gap-2">
          {c.offerKind === 'FLASH' && (
            <span className="inline-flex items-center gap-1 text-xs font-bold text-white bg-accent rounded-full px-2 py-0.5">
              <Zap size={12} /> {t('offers.flash')}
            </span>
          )}
          <Countdown endsAt={c.endsAt} />
        </div>
      </Link>
      <div className="p-4 space-y-3">
        <div>
          <h3 className="text-lg font-black text-text-primary">{title}</h3>
          {description && <p className="text-sm text-text-muted">{description}</p>}
        </div>
        {c.offers.length > 0 && <ProductRow products={limit ? c.offers.slice(0, limit) : c.offers} style={HomeSectionStyle.CAROUSEL} />}
      </div>
    </div>
  );
}

function SectionBody({ s }: { s: FeedSection }) {
  const navigate = useNavigate();
  switch (s.type) {
    case HomeSectionType.BANNER_CAROUSEL:
      return (
        <div className="flex gap-3 overflow-x-auto pb-2 -mx-4 px-4 scrollbar-hide snap-x">
          {(s.items as FeedAd[]).map((ad) => (
            <AdCard key={ad.id} ad={ad} />
          ))}
        </div>
      );
    case HomeSectionType.BANNER:
      return <AdCard ad={(s.items as FeedAd[])[0]} wide />;
    case HomeSectionType.CATEGORIES:
      return (
        <div className={s.style === HomeSectionStyle.GRID ? 'grid grid-cols-4 sm:grid-cols-6 lg:grid-cols-8 gap-4' : 'flex gap-4 overflow-x-auto pb-3 scrollbar-hide -mx-4 px-4'}>
          {(s.items as FeedCategory[]).map((c) => (
            <button key={c.id} type="button" onClick={() => navigate(`/search?categoryId=${c.id}`)} className="flex flex-col items-center gap-2 flex-shrink-0">
              <div className="w-20 h-20 rounded-2xl flex items-center justify-center overflow-hidden shadow-card bg-white">
                {c.iconUrl ? (
                  <img src={getImageUrl(c.iconUrl)} alt={c.name} className="w-14 h-14 object-contain" />
                ) : (
                  <span className="text-2xl font-black" style={{ color: c.color || '#10B981' }}>
                    {c.name[0]}
                  </span>
                )}
              </div>
              <span className="text-xs font-semibold text-text-secondary text-center w-20 leading-tight line-clamp-2">{c.name}</span>
            </button>
          ))}
        </div>
      );
    case HomeSectionType.STORES:
      return s.style === HomeSectionStyle.CAROUSEL ? (
        <div className="flex gap-3 overflow-x-auto pb-2 -mx-4 px-4 scrollbar-hide">
          {(s.items as FeedStore[]).map((v) => (
            <div key={v.id} className="flex-shrink-0 w-56">
              <VendorCard vendor={toVendor(v)} />
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {(s.items as FeedStore[]).map((v) => (
            <VendorCard key={v.id} vendor={toVendor(v)} />
          ))}
        </div>
      );
    case HomeSectionType.PRODUCTS:
      return <ProductRow products={s.items as FeedProduct[]} style={s.style} />;
    case HomeSectionType.OFFERS:
      return <ProductRow products={s.items as FeedProduct[]} style={s.style} />;
    case HomeSectionType.CAMPAIGN:
      return <CampaignCard c={(s.items as FeedCampaign[])[0]} limit={s.limit} />;
    default:
      return null;
  }
}

const seeAll = (s: FeedSection): string | null => {
  if (!s.showSeeAll) return null;
  const src = s.source as unknown as Record<string, string | undefined>;
  switch (s.type) {
    case HomeSectionType.STORES:
      return src.mode === 'BY_TYPE' ? `/stores?type=${src.vendorType}` : '/stores';
    case HomeSectionType.PRODUCTS:
      return src.mode === 'CATEGORY' ? `/search?categoryId=${src.categoryId}` : '/search';
    case HomeSectionType.OFFERS:
      return src.mode === 'CAMPAIGN' ? `/campaigns/${src.campaignId}` : '/offers';
    case HomeSectionType.CATEGORIES:
      return '/search';
    case HomeSectionType.CAMPAIGN:
      return `/campaigns/${src.campaignId}`;
    default:
      return null;
  }
};

/** Renders the data sections (the hero covers LOCATION_HEADER and SEARCH). */
export function HomeFeed({ sections }: { sections: FeedSection[] }) {
  const { i18n } = useTranslation();
  const shown = sections.filter(
    (s) => KNOWN_HOME_SECTION_TYPES.has(s.type) && s.type !== HomeSectionType.LOCATION_HEADER && s.type !== HomeSectionType.SEARCH && s.items.length > 0,
  );
  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-10" data-testid="home-feed">
      {shown.map((s) => (
        <section key={s.id} data-section-type={s.type}>
          <FeedHeader title={localizedText(s.title, i18n.language)} to={seeAll(s)} />
          <SectionBody s={s} />
        </section>
      ))}
    </div>
  );
}
