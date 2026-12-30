import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import {
  MapPin, Plus, Check, CreditCard, Ban, ArrowRight,
  AlertCircle, ChevronLeft,
} from 'lucide-react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { isPricesChanged } from '@city-market/shared';
import { useCartQuote, quoteItems } from '@/features/cart/useCartQuote';
import { OfferPrice } from '@/features/offers/OfferPrice';
import { UserService } from '@/services/api/userService';
import { OrderService } from '@/services/api/orderService';
import { useCartStore } from '@/store/cartStore';
import { MeasurementType } from '@/types';
import { formatPrice } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/Skeleton';
import { useTranslation } from 'react-i18next';
import { useLanguage } from '@/hooks/useLanguage';
import toast from 'react-hot-toast';
import type { Address } from '@/types';

export default function CheckoutPage() {
  const navigate = useNavigate();
  const items = useCartStore((s) => s.items);
  const clearCart = useCartStore((s) => s.clearCart);
  const [selectedAddressId, setSelectedAddressId] = useState<string | null>(null);
  const { t } = useTranslation();
  const { isRTL } = useLanguage();

  const { data: profile } = useQuery({
    queryKey: ['profile'],
    queryFn: UserService.getProfile,
  });

  const { data: addressesData, isLoading: addressesLoading } = useQuery({
    queryKey: ['addresses'],
    queryFn: UserService.getAddresses,
  });

  const addresses: Address[] = addressesData ?? [];

  // Auto-select first/default address when addresses load
  if (addresses.length > 0 && !selectedAddressId) {
    const def = addresses.find((a) => a.isDefault) || addresses[0];
    if (def) setSelectedAddressId(def.id);
  }

  const selectedAddress = addresses.find((a: Address) => a.id === selectedAddressId);

  // What the order costs now (offers, delivery fee): shown here and confirmed by its hash
  const quote = useCartQuote(items, selectedAddress ?? null);
  const priced = quote.data;
  const quoteReady = !!priced && !quote.isPlaceholderData && !quote.isFetching;
  const hasPenalty = profile?.hasPenalty === true;

  const orderMutation = useMutation({
    mutationFn: OrderService.createOrder,
    onSuccess: () => {
      clearCart();
      toast.success(t('checkout.success'));
      navigate('/orders');
    },
    onError: (err: any) => {
      if (isPricesChanged(err)) {
        // Something changed since the customer saw the total (an offer ended, a price moved)
        void quote.refetch();
        toast.error(t('offers.prices_changed'));
        return;
      }
      toast.error(err?.response?.data?.message || t('checkout.failed_to_place_order'));
    },
  });

  const handleConfirmOrder = () => {
    if (!selectedAddressId || !selectedAddress) {
      toast.error(t('checkout.select_address'));
      return;
    }

    orderMutation.mutate({
      items: quoteItems(items),
      deliveryAddress: selectedAddress.address,
      deliveryLatitude: selectedAddress.latitude,
      deliveryLongitude: selectedAddress.longitude,
      quoteHash: priced?.quoteHash,
    });
  };

  const isDisabled = orderMutation.isPending || hasPenalty || !selectedAddressId || !quoteReady;

  if (addressesLoading) {
    return (
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6 space-y-4">
        {[...Array(3)].map((_, i) => <Skeleton key={i} className="h-20 rounded-2xl" />)}
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6">
      <div className="flex items-center gap-3 mb-6">
        <button
          onClick={() => navigate(-1)}
          className="w-9 h-9 flex items-center justify-center rounded-xl bg-white shadow-soft text-text-muted hover:text-text-primary transition-colors"
        >
          {isRTL ? <ChevronLeft size={20} className="rotate-180" /> : <ChevronLeft size={20} />}
        </button>
        <h1 className="text-2xl font-black text-text-primary tracking-tight">{t('checkout.title')}</h1>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left: Address + Payment */}
        <div className="lg:col-span-2 space-y-5">

          {/* Delivery Address */}
          <section className="bg-white rounded-2xl shadow-card p-5">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-bold text-text-primary">{t('checkout.address')}</h2>
              <Link
                to="/addresses"
                className="flex items-center gap-1.5 text-sm font-semibold text-primary-darker bg-primary-xlight px-3 py-1.5 rounded-full hover:bg-primary-light transition-colors"
              >
                <Plus size={14} />
                {t('addresses.add_new')}
              </Link>
            </div>

            {addresses.length === 0 ? (
              <Link to="/addresses">
                <div className="border-2 border-dashed border-border rounded-2xl p-8 flex flex-col items-center text-center hover:border-primary transition-colors">
                  <div className="w-12 h-12 bg-primary-xlight rounded-full flex items-center justify-center mb-3">
                    <MapPin size={22} className="text-primary-darker" />
                  </div>
                  <p className="font-bold text-primary-darker mb-1">{t('addresses.add_new')}</p>
                  <p className="text-xs text-text-muted">{t('addresses.add_hint')}</p>
                </div>
              </Link>
            ) : (
              <div className="space-y-3">
                {addresses.map((address: Address) => {
                  const isSelected = selectedAddressId === address.id;
                  return (
                    <motion.button
                      key={address.id}
                      whileTap={{ scale: 0.99 }}
                      onClick={() => setSelectedAddressId(address.id)}
                      className={`w-full flex items-center gap-3 p-4 rounded-xl border-2 transition-all text-left ${
                        isSelected
                          ? 'border-primary bg-primary-xlight'
                          : 'border-border bg-white hover:border-gray-300'
                      }`}
                    >
                      <div
                        className={`w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 ${
                          isSelected ? 'bg-primary' : 'bg-gray-100'
                        }`}
                      >
                        <MapPin
                          size={18}
                          className={isSelected ? 'text-white' : 'text-text-muted'}
                        />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p
                          className={`text-sm font-bold mb-0.5 ${
                            isSelected ? 'text-primary' : 'text-text-primary'
                          }`}
                        >
                          {address.label}
                        </p>
                        <p className="text-xs text-text-muted leading-relaxed line-clamp-2">
                          {address.address}
                        </p>
                      </div>
                      {isSelected && (
                        <div className="w-6 h-6 rounded-full bg-primary flex items-center justify-center flex-shrink-0">
                          <Check size={13} className="text-white" strokeWidth={3} />
                        </div>
                      )}
                    </motion.button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Payment Method */}
          <section className="bg-white rounded-2xl shadow-card p-5">
            <h2 className="font-bold text-text-primary mb-4">{t('checkout.payment_method')}</h2>

            {hasPenalty ? (
              <div className="flex items-start gap-3 bg-error-light border border-red-200 rounded-xl p-4">
                <Ban size={20} className="text-error flex-shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-bold text-error mb-1">{t('checkout.cod_blocked_title')}</p>
                  <p className="text-xs text-red-700">{t('checkout.cod_blocked_desc')}</p>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-3 p-4 rounded-xl border-2 border-primary bg-primary-xlight">
                <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center">
                  <CreditCard size={18} className="text-primary" />
                </div>
                <div className="flex-1">
                  <p className="text-sm font-bold text-text-primary">{t('checkout.cash_on_delivery')}</p>
                  <p className="text-xs text-text-muted">{t('checkout.cash_description')}</p>
                </div>
                <div className="w-5 h-5 rounded-full border-2 border-primary flex items-center justify-center">
                  <div className="w-2.5 h-2.5 rounded-full bg-primary" />
                </div>
              </div>
            )}
          </section>
        </div>

        {/* Right: Summary */}
        <div className="lg:col-span-1">
          <div className="bg-white rounded-2xl shadow-card p-5 sticky top-24">
            <h2 className="font-bold text-text-primary mb-4">{t('checkout.order_summary')}</h2>

            {/* Items */}
            <div className="space-y-2 mb-4 max-h-40 overflow-y-auto">
              {items.map((item) => {
                const isWeight = item.measurementType === MeasurementType.WEIGHT;
                const line = quote.lines.get(item.id);
                const lineTotal = line
                  ? line.totalPrice
                  : isWeight
                    ? (item.price * (item.weightGrams || 0)) / 1000
                    : item.price * (item.quantity || 0);
                return (
                  <div key={item.id} className="flex justify-between text-xs">
                    <span className="text-text-muted truncate flex-1 pr-2">
                      {item.name}
                      {line?.originalUnitPrice != null && (
                        <span className="ms-1 inline-block">
                          <OfferPrice price={line.originalUnitPrice} salePrice={line.unitPrice} size="sm" perKg={isWeight} />
                        </span>
                      )}
                    </span>
                    <span className="font-semibold text-text-primary flex-shrink-0">
                      {formatPrice(lineTotal)}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="h-px bg-border mb-3" />

            <div className="space-y-2 mb-4">
              <div className="flex justify-between text-sm">
                <span className="text-text-muted">{t('cart.subtotal')}</span>
                <span className="font-semibold">{priced ? formatPrice(priced.subtotal) : '—'}</span>
              </div>
              {!!priced?.offerDiscountAmount && (
                <div className="flex justify-between text-sm" data-testid="checkout-savings">
                  <span className="text-error font-semibold">{t('offers.you_save')}</span>
                  <span className="font-bold text-error">−{formatPrice(priced.offerDiscountAmount)}</span>
                </div>
              )}
              <div className="flex justify-between text-sm">
                <span className="text-text-muted">{t('checkout.delivery_fee')}</span>
                <span className="font-semibold">
                  {!selectedAddress || !quoteReady ? (
                    <span className="text-text-muted">{t('checkout.calculating')}</span>
                  ) : (
                    formatPrice(priced!.deliveryFee)
                  )}
                </span>
              </div>
            </div>

            <div className="h-px bg-border mb-4" />

            <div className="flex justify-between items-center mb-5">
              <span className="font-bold text-text-primary">{t('checkout.grand_total')}</span>
              <span className="text-2xl font-black text-primary" data-testid="checkout-total">{priced ? formatPrice(priced.totalAmount) : '—'}</span>
            </div>
            {quote.isError && (
              <div className="flex items-center justify-between gap-2 mb-3 text-xs text-error" role="alert">
                <span>{t('offers.quote_failed')}</span>
                <button type="button" className="font-bold underline" onClick={() => void quote.refetch()}>
                  {t('common.retry')}
                </button>
              </div>
            )}
            {priced?.offersUnavailable && <p className="text-xs text-text-muted mb-3">{t('offers.unavailable_now')}</p>}

            <Button
              fullWidth
              size="lg"
              onClick={handleConfirmOrder}
              disabled={isDisabled}
              loading={orderMutation.isPending}
              iconRight={<ArrowRight size={18} />}
            >
              {t('checkout.confirm_order')}
            </Button>

            {hasPenalty && (
              <div className="flex items-center gap-2 mt-3 text-xs text-error">
                <AlertCircle size={13} />
                {t('checkout.cod_blocked_desc')}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
