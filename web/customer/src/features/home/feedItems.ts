import { useEffect, useRef } from 'react';
import type { FeedProduct, FeedStore } from '@city-market/shared';
import type { Vendor, VendorProduct } from '@/types';
import { MeasurementType } from '@/types';

// Feed items as the app's own card types, and impression tracking by visibility.

export const toVendorProduct = (p: FeedProduct): VendorProduct => ({
  id: p.id,
  name: p.name,
  price: p.price,
  imageUrl: p.imageUrl ?? undefined,
  measurementType: p.measurementType === 'WEIGHT' ? MeasurementType.WEIGHT : MeasurementType.UNIT,
  vendorId: p.vendorId,
  vendorName: p.shopName,
  isAvailable: p.isAvailable,
  offer: p.offer,
});

export const toVendor = (s: FeedStore): Vendor => ({
  id: s.id,
  shopName: s.shopName,
  type: s.type ?? '',
  storeImage: s.storeImage ?? undefined,
  isOpen: s.status === 'OPEN',
  rating: s.averageRating || undefined,
  reviewCount: s.totalRatings || undefined,
  address: s.address ?? undefined,
});

/** Calls `onSeen` once, when at least half of the element has been on screen. */
export function useSeen<T extends Element>(onSeen: () => void) {
  const ref = useRef<T>(null);
  const done = useRef(false);
  const cb = useRef(onSeen);
  useEffect(() => {
    cb.current = onSeen;
  });
  useEffect(() => {
    const el = ref.current;
    if (!el || done.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      done.current = true;
      cb.current();
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !done.current) {
          done.current = true;
          cb.current();
          io.disconnect();
        }
      },
      { threshold: 0.5 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return ref;
}
