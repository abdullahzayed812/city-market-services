import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ImageIcon, Loader2, Upload } from "lucide-react";
import { MARKETING_IMAGE_MAX_BYTES, MARKETING_IMAGE_RULES, memIsoToLocalInput, memLocalInputToIso, type MarketingImagePurpose } from "@city-market/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { mktApi, mktErrorText } from "./mkt";

export const textareaClass =
    "flex min-h-[72px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
export const selectClass = "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm";

const STATUS_CLASS: Record<string, string> = {
    DRAFT: "bg-gray-100 text-gray-800 border-gray-200",
    PENDING_REVIEW: "bg-amber-100 text-amber-900 border-amber-200",
    APPROVED: "bg-green-100 text-green-800 border-green-200",
    ACTIVE: "bg-green-100 text-green-800 border-green-200",
    RUNNING: "bg-green-100 text-green-800 border-green-200",
    PUBLISHED: "bg-green-100 text-green-800 border-green-200",
    SCHEDULED: "bg-blue-100 text-blue-800 border-blue-200",
    PAUSED: "bg-orange-100 text-orange-900 border-orange-200",
    REJECTED: "bg-red-100 text-red-800 border-red-200",
    EXPIRED: "bg-gray-100 text-gray-500 border-gray-200",
    ENDED: "bg-gray-100 text-gray-500 border-gray-200",
    WITHDRAWN: "bg-gray-100 text-gray-500 border-gray-200",
    ARCHIVED: "bg-gray-100 text-gray-500 border-gray-200",
};

export const StatusBadge: React.FC<{ status: string }> = ({ status }) => {
    const { t } = useTranslation();
    return (
        <Badge variant="outline" className={cn(STATUS_CLASS[status])}>
            {t(`mkt.status.${status}`, status)}
        </Badge>
    );
};

export const ErrorText: React.FC<{ error: string | null }> = ({ error }) =>
    error ? (
        <p role="alert" className="text-sm text-red-600" data-testid="mkt-error">
            {error}
        </p>
    ) : null;

export const Field: React.FC<{ label: string; hint?: string; children: React.ReactNode; className?: string }> = ({ label, hint, children, className }) => (
    <div className={cn("space-y-1", className)}>
        <Label>{label}</Label>
        {children}
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
);

/** Local date-time input bound to an ISO instant (sent with its zone, as the API requires). */
export const DateTimeInput: React.FC<{ value: string | null; onChange: (iso: string | null) => void; disabled?: boolean; testId?: string }> = ({ value, onChange, disabled, testId }) => (
    <Input type="datetime-local" data-testid={testId} disabled={disabled} value={memIsoToLocalInput(value)} onChange={(e) => onChange(memLocalInputToIso(e.target.value))} />
);

/** Admin marketing image: uploaded to R2 by media-service (validated for `purpose`); no typed URLs. */
export const MarketingImageField: React.FC<{
    purpose: MarketingImagePurpose;
    imageUrl: string | null;
    onUploaded: (r: { key: string; url: string; width: number; height: number }) => void;
    disabled?: boolean;
}> = ({ purpose, imageUrl, onUploaded, disabled }) => {
    const { t } = useTranslation();
    const ref = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const rule = MARKETING_IMAGE_RULES[purpose];
    const onFile = async (file: File | undefined) => {
        if (!file) return;
        setError(null);
        if (file.size > MARKETING_IMAGE_MAX_BYTES) {
            setError(t("mkt.errors.image_too_large"));
            return;
        }
        setBusy(true);
        try {
            const r = await mktApi.uploadImage(file, purpose);
            onUploaded(r);
        } catch (err) {
            setError(mktErrorText(err));
        } finally {
            setBusy(false);
            if (ref.current) ref.current.value = "";
        }
    };
    return (
        <div className="space-y-2">
            <div className="flex items-center gap-3">
                <div className="flex h-20 w-36 items-center justify-center overflow-hidden rounded-md border bg-muted">
                    {imageUrl ? <img src={imageUrl} alt="" className="h-full w-full object-cover" /> : <ImageIcon className="h-6 w-6 text-muted-foreground" />}
                </div>
                <div className="space-y-1">
                    <input ref={ref} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" data-testid="mkt-image-input" onChange={(e) => onFile(e.target.files?.[0])} />
                    <Button type="button" variant="outline" size="sm" disabled={busy || disabled} onClick={() => ref.current?.click()}>
                        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} {imageUrl ? t("mkt.image.replace") : t("mkt.image.upload")}
                    </Button>
                    <p className="text-xs text-muted-foreground">
                        {t("mkt.image.rule", { ratio: rule.aspectLabel, width: rule.minWidth, height: rule.minHeight, mb: Math.round(MARKETING_IMAGE_MAX_BYTES / 1024 / 1024) })}
                    </p>
                </div>
            </div>
            <ErrorText error={error} />
        </div>
    );
};

/** Confirmation with an optional or required note (shown to the merchant for offer decisions). */
export const NoteDialog: React.FC<{
    open: boolean;
    title: string;
    body: string;
    confirmLabel: string;
    noteRequired?: boolean;
    withNote?: boolean;
    destructive?: boolean;
    busy?: boolean;
    error?: string | null;
    onConfirm: (note: string) => void;
    onClose: () => void;
}> = ({ open, title, body, confirmLabel, noteRequired, withNote = true, destructive, busy, error, onConfirm, onClose }) => {
    const { t } = useTranslation();
    const [note, setNote] = useState("");
    const tooShort = noteRequired && note.replace(/[^\p{L}\p{N}]/gu, "").length < 5;
    return (
        <Dialog open={open} onOpenChange={(o) => (!o ? onClose() : undefined)}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{body}</DialogDescription>
                </DialogHeader>
                {withNote ? (
                    <Field label={noteRequired ? t("mkt.note_required") : t("mkt.note_optional")}>
                        <textarea className={textareaClass} maxLength={1000} value={note} data-testid="mkt-note" onChange={(e) => setNote(e.target.value)} />
                    </Field>
                ) : null}
                <ErrorText error={error ?? null} />
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>
                        {t("common.cancel")}
                    </Button>
                    <Button variant={destructive ? "destructive" : "default"} disabled={busy || tooShort} data-testid="mkt-confirm" onClick={() => onConfirm(note.trim())}>
                        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} {confirmLabel}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export const Loading: React.FC = () => {
    const { t } = useTranslation();
    return (
        <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> {t("common.loading")}
        </div>
    );
};
