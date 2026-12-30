import { useTranslation } from 'react-i18next';
import { formatPrice } from '@/lib/utils';

/** Price with an offer: the offer price, the regular price struck through and the discount. */
export function OfferPrice({ price, salePrice, discountPct, perKg, size = 'md' }: { price: number; salePrice?: number | null; discountPct?: number | null; perKg?: boolean; size?: 'sm' | 'md' | 'lg' }) {
  const { t } = useTranslation();
  const main = size === 'lg' ? 'text-2xl' : size === 'sm' ? 'text-sm' : 'text-base';
  const hasOffer = salePrice != null && salePrice < price;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-1.5" data-testid="offer-price">
      <span className={`${main} font-black ${hasOffer ? 'text-error' : 'text-text-primary'}`}>{formatPrice(hasOffer ? salePrice! : price)}</span>
      {perKg && <span className="text-[11px] text-text-muted">/{t('common.kg')}</span>}
      {hasOffer && (
        <>
          <span className="text-xs text-text-muted line-through">{formatPrice(price)}</span>
          {discountPct ? <span className="text-[10px] font-bold text-white bg-error rounded-full px-1.5 py-0.5">−{Math.round(discountPct)}%</span> : null}
        </>
      )}
    </span>
  );
}
