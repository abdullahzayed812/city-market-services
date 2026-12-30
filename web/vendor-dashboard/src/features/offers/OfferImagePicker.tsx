import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ImagePlus, Loader2, RefreshCw, X } from "lucide-react";
import { MARKETING_IMAGE_MAX_BYTES, MARKETING_IMAGE_RULES, MarketingImagePurpose, checkMarketingImage } from "@city-market/shared";
import { Button } from "@/components/ui/button";
import { merchantMarketing } from "@/services/api/marketing.service";
import { useOfferErrorText } from "./offers";

const RULE = MARKETING_IMAGE_RULES[MarketingImagePurpose.OFFER_IMAGE];
const TYPES = ["image/jpeg", "image/png", "image/webp"];

const dimensions = (file: File) =>
  new Promise<{ width: number; height: number }>((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      reject(new Error("image_corrupted"));
      URL.revokeObjectURL(url);
    };
    img.src = url;
  });

// Optional offer image: uploaded to private storage (R2) and shown to customers only once the
// offer is approved. The server re-checks the content; these checks only save a round trip.
export const OfferImagePicker: React.FC<{
  value: { key: string; url: string | null } | null;
  onChange: (v: { key: string; url: string | null } | null) => void;
  onBusyChange?: (busy: boolean) => void;
  disabled?: boolean;
}> = ({ value, onChange, onBusyChange, disabled }) => {
  const { t } = useTranslation();
  const errorText = useOfferErrorText();
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      if (!TYPES.includes(file.type)) throw new Error("unsupported_image_type");
      if (file.size > MARKETING_IMAGE_MAX_BYTES) throw new Error("image_too_large");
      // jsdom and some browsers can't decode every file here: the server decides then
      const dims = await dimensions(file).catch(() => null);
      const problem = dims ? checkMarketingImage(MarketingImagePurpose.OFFER_IMAGE, dims.width, dims.height) : null;
      if (problem) throw new Error(problem);
      setBusy(true);
      onBusyChange?.(true);
      const r = await merchantMarketing.uploadOfferImage(file);
      onChange({ key: r.key, url: r.url });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
      if (ref.current) ref.current.value = "";
    }
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-3">
        <div className="flex h-24 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted">
          {busy ? (
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          ) : value?.url ? (
            <img src={value.url} alt="" className="h-full w-full object-cover" />
          ) : (
            <ImagePlus className="h-6 w-6 text-muted-foreground" />
          )}
        </div>
        <div className="space-y-1">
          <input ref={ref} type="file" accept={TYPES.join(",")} className="hidden" data-testid="offer-image-input" onChange={(e) => pick(e.target.files?.[0])} />
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busy || disabled} onClick={() => ref.current?.click()}>
              {value ? <RefreshCw className="me-1 h-4 w-4" /> : <ImagePlus className="me-1 h-4 w-4" />}
              {value ? t("offers.image.replace") : t("offers.image.upload")}
            </Button>
            {value && (
              <Button type="button" variant="ghost" size="sm" disabled={busy || disabled} onClick={() => onChange(null)}>
                <X className="me-1 h-4 w-4" /> {t("offers.image.remove")}
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {t("offers.image.rule", { ratio: RULE.aspectLabel, width: RULE.minWidth, height: RULE.minHeight, mb: Math.round(MARKETING_IMAGE_MAX_BYTES / 1024 / 1024) })}
          </p>
        </div>
      </div>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
};
