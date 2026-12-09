import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
    AppExperienceEmergencyMode,
    AppExperienceKey,
    AppExperienceRuleMode,
    MEM_ADMIN_BASELINE_FIELDS,
    MemAdminQueryKeys,
    emptyMemRuleForm,
    memBaselineChanges,
    memBaselineFormFrom,
    memForceUpdateAffectsAllBuilds,
    memIsoToLocalInput,
    memLocalInputToIso,
    memRuleCreateBody,
    memRuleFormFrom,
    memRuleUpdateBody,
    type MemAdminConfigView,
    type MemAdminMutation,
    type MemAdminRuleView,
    type MemBaselineForm,
    type MemRuleForm,
} from "@city-market/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { appLabel, handleMemWriteError, memApi } from "./mem";
import { ModeBadge, Notice } from "./MemBits";

const snake = (k: string) => k.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
const textareaClass =
    "flex min-h-[80px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const selectClass = "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm";

/** After any successful write: refresh every MEM query, tell the admin, warn about cache lag. */
const useAfterWrite = () => {
    const qc = useQueryClient();
    const { t } = useTranslation();
    return (r: MemAdminMutation<unknown>, message: string) => {
        qc.invalidateQueries({ queryKey: [MemAdminQueryKeys.root] });
        toast({ title: message, description: r.cacheInvalidated ? undefined : t("mem.cache_lag") });
    };
};

const ErrorText: React.FC<{ error: string | null }> = ({ error }) =>
    error ? (
        <p role="alert" className="text-sm text-red-600" data-testid="mem-error">
            {error}
        </p>
    ) : null;

// ---------------------------------------------------------------------------

export const ConfirmDialog: React.FC<{
    open: boolean;
    title: string;
    body: string;
    confirmLabel: string;
    destructive?: boolean;
    busy?: boolean;
    onConfirm: () => void;
    onClose: () => void;
    children?: React.ReactNode;
}> = ({ open, title, body, confirmLabel, destructive, busy, onConfirm, onClose, children }) => {
    const { t } = useTranslation();
    return (
        <Dialog open={open} onOpenChange={(o) => (!o ? onClose() : undefined)}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{body}</DialogDescription>
                </DialogHeader>
                {children}
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>
                        {t("common.cancel")}
                    </Button>
                    <Button variant={destructive ? "destructive" : "default"} onClick={onConfirm} disabled={busy} data-testid="mem-confirm">
                        {confirmLabel}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

// ---------------------------------------------------------------------------
// Emergency (APP_EMERGENCY): form, then an explicit confirmation step.

type EmergencyMode = AppExperienceEmergencyMode.MAINTENANCE | AppExperienceEmergencyMode.COMING_SOON;

export const EmergencyDialog: React.FC<{ open: boolean; onClose: () => void; config: MemAdminConfigView }> = ({ open, onClose, config }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const after = useAfterWrite();
    const active = config.emergency.active;
    const app = appLabel(config.appKey);
    const [mode, setMode] = useState<EmergencyMode>(AppExperienceEmergencyMode.MAINTENANCE);
    const [blockNewWork, setBlockNewWork] = useState(true);
    const [reason, setReason] = useState("");
    const [confirming, setConfirming] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const run = useMutation({
        mutationFn: () =>
            active
                ? memApi.deactivateEmergency(config.appKey, reason.trim(), config.configVersion)
                : memApi.activateEmergency(config.appKey, { mode, reason: reason.trim(), blockNewWork }, config.configVersion),
        onSuccess: (r) => {
            after(r, t(active ? "mem.emergency.deactivated" : "mem.emergency.activated"));
            onClose();
        },
        onError: (err) => {
            setConfirming(false);
            setError(handleMemWriteError(err, qc));
        },
    });

    return (
        <Dialog open={open} onOpenChange={(o) => (!o ? onClose() : undefined)}>
            <DialogContent className="max-w-lg">
                <DialogHeader>
                    <DialogTitle>
                        {confirming
                            ? t(active ? "mem.emergency.confirm_off_title" : "mem.emergency.confirm_on_title", { app })
                            : `${t("mem.emergency.title")} · ${app}`}
                    </DialogTitle>
                    <DialogDescription>
                        {confirming
                            ? active
                                ? t("mem.emergency.confirm_off_body", { app })
                                : t("mem.emergency.confirm_on_body", { app, mode: t(`mem.modes.${mode}`) })
                            : t("mem.emergency.explain")}
                    </DialogDescription>
                </DialogHeader>
                {!confirming ? (
                    <div className="space-y-4">
                        {!active ? (
                            <>
                                <div className="space-y-1">
                                    <Label htmlFor="mem-em-mode">{t("mem.emergency.mode")}</Label>
                                    <select id="mem-em-mode" className={selectClass} value={mode} onChange={(e) => setMode(e.target.value as EmergencyMode)}>
                                        <option value={AppExperienceEmergencyMode.MAINTENANCE}>{t("mem.modes.MAINTENANCE")}</option>
                                        <option value={AppExperienceEmergencyMode.COMING_SOON}>{t("mem.modes.COMING_SOON")}</option>
                                    </select>
                                </div>
                                <label className="flex items-center gap-2 text-sm">
                                    <input type="checkbox" checked={blockNewWork} onChange={(e) => setBlockNewWork(e.target.checked)} />
                                    {t("mem.emergency.block_new_work")}
                                </label>
                            </>
                        ) : null}
                        <div className="space-y-1">
                            <Label htmlFor="mem-em-reason">{t("mem.emergency.reason")}</Label>
                            <textarea id="mem-em-reason" className={textareaClass} value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} />
                            <p className="text-xs text-muted-foreground">{t("mem.emergency.reason_hint")}</p>
                        </div>
                        <ErrorText error={error} />
                    </div>
                ) : null}
                <DialogFooter>
                    <Button variant="outline" onClick={() => (confirming ? setConfirming(false) : onClose())}>
                        {t("common.cancel")}
                    </Button>
                    {confirming ? (
                        <Button variant={active ? "default" : "destructive"} onClick={() => run.mutate()} disabled={run.isPending} data-testid="mem-confirm">
                            {t(active ? "mem.emergency.confirm_off" : "mem.emergency.confirm_on")}
                        </Button>
                    ) : (
                        <Button
                            variant={active ? "default" : "destructive"}
                            onClick={() => {
                                setError(null);
                                setConfirming(true);
                            }}
                            data-testid="mem-emergency-continue"
                        >
                            {t(active ? "mem.emergency.deactivate" : "mem.emergency.activate")}
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

// ---------------------------------------------------------------------------
// Rule create / edit (APP_CONTROL). The backend validates the fields; only the date input
// format is checked here (it must become an instant before it can be sent).

const DATE_FIELDS = ["startsAt", "endsAt", "countdownTo"] as const;
type DateField = (typeof DATE_FIELDS)[number];

export const RuleDialog: React.FC<{
    open: boolean;
    onClose: () => void;
    appKey: AppExperienceKey;
    configVersion: number;
    rule?: MemAdminRuleView | null;
    mode?: AppExperienceRuleMode;
}> = ({ open, onClose, appKey, configVersion, rule, mode }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const after = useAfterWrite();
    // Mounted only while open, so the form starts from the rule (or empty) each time
    const [form, setForm] = useState<MemRuleForm>(() => {
        if (!rule) return emptyMemRuleForm(mode ?? AppExperienceRuleMode.ANNOUNCEMENT);
        const f = memRuleFormFrom(rule);
        return { ...f, startsAt: memIsoToLocalInput(f.startsAt), endsAt: memIsoToLocalInput(f.endsAt), countdownTo: memIsoToLocalInput(f.countdownTo) };
    });
    const [reason, setReason] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [dateErrors, setDateErrors] = useState<Partial<Record<DateField, string>>>({});
    const set = <K extends keyof MemRuleForm>(k: K, v: MemRuleForm[K]) => setForm((f) => ({ ...f, [k]: v }));

    const withInstants = (): MemRuleForm | null => {
        const errs: Partial<Record<DateField, string>> = {};
        const out = { ...form };
        for (const k of DATE_FIELDS) {
            const v = form[k].trim();
            if (!v) continue;
            const iso = memLocalInputToIso(v);
            if (iso) out[k] = iso;
            else errs[k] = t("mem.rules.invalid_date");
        }
        setDateErrors(errs);
        return Object.keys(errs).length ? null : out;
    };

    const save = useMutation({
        mutationFn: (f: { form: MemRuleForm; schedule: boolean }) =>
            rule
                ? memApi.updateRule(appKey, rule.id, memRuleUpdateBody(rule, f.form), configVersion, reason)
                : memApi.createRule(appKey, memRuleCreateBody(f.form, f.schedule), configVersion, reason),
        onSuccess: (r) => {
            after(r, t(rule ? "mem.rules.updated" : "mem.rules.created"));
            onClose();
        },
        onError: (err) => setError(handleMemWriteError(err, qc)),
    });
    const submit = (schedule: boolean) => {
        setError(null);
        const f = withInstants();
        if (f) save.mutate({ form: f, schedule });
    };

    const blocking = form.mode === AppExperienceRuleMode.MAINTENANCE || form.mode === AppExperienceRuleMode.COMING_SOON;
    const text = (k: "titleAr" | "titleEn" | "priority" | "imageUrl" | "ctaLabelAr" | "ctaLabelEn" | "ctaUrl", dir?: "rtl" | "ltr") => (
        <div className="space-y-1">
            <Label htmlFor={`mem-rule-${k}`}>{t(`mem.fields.${snake(k)}`)}</Label>
            <Input id={`mem-rule-${k}`} dir={dir} value={form[k]} onChange={(e) => set(k, e.target.value)} />
        </div>
    );
    const area = (k: "bodyAr" | "bodyEn", dir: "rtl" | "ltr") => (
        <div className="space-y-1">
            <Label htmlFor={`mem-rule-${k}`}>{t(`mem.fields.${snake(k)}`)}</Label>
            <textarea id={`mem-rule-${k}`} dir={dir} className={textareaClass} value={form[k]} onChange={(e) => set(k, e.target.value)} />
        </div>
    );
    const date = (k: DateField) => (
        <div className="space-y-1">
            <Label htmlFor={`mem-rule-${k}`}>{t(`mem.fields.${snake(k)}`)}</Label>
            <Input id={`mem-rule-${k}`} type="datetime-local" value={form[k]} onChange={(e) => set(k, e.target.value)} />
            {dateErrors[k] ? <p className="text-xs text-red-600">{dateErrors[k]}</p> : null}
        </div>
    );
    const check = (k: "allowActiveWork" | "blockNewWork" | "dismissible") => (
        <label key={k} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form[k]} onChange={(e) => set(k, e.target.checked)} />
            {t(`mem.fields.${snake(k)}`)}
        </label>
    );

    return (
        <Dialog open={open} onOpenChange={(o) => (!o ? onClose() : undefined)}>
            <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        {rule ? t("mem.rules.edit_title") : t("mem.rules.new_title")} <ModeBadge mode={form.mode} />
                    </DialogTitle>
                    <DialogDescription>
                        {appLabel(appKey)} · {t("mem.rules.date_format_hint")}
                    </DialogDescription>
                </DialogHeader>
                <div className="grid gap-4 sm:grid-cols-2">
                    {text("titleAr", "rtl")}
                    {text("titleEn", "ltr")}
                    {area("bodyAr", "rtl")}
                    {area("bodyEn", "ltr")}
                    {date("startsAt")}
                    {date("endsAt")}
                    {form.mode === AppExperienceRuleMode.COMING_SOON ? date("countdownTo") : null}
                    {text("priority")}
                    <div className="space-y-2 sm:col-span-2">{blocking ? [check("blockNewWork"), check("allowActiveWork")] : check("dismissible")}</div>
                    {text("imageUrl", "ltr")}
                    {text("ctaUrl", "ltr")}
                    {text("ctaLabelAr", "rtl")}
                    {text("ctaLabelEn", "ltr")}
                    <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor="mem-rule-reason">{t("mem.fields.reason")}</Label>
                        <Input id="mem-rule-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                    </div>
                </div>
                <ErrorText error={error} />
                <DialogFooter>
                    <Button variant="outline" onClick={onClose}>
                        {t("common.cancel")}
                    </Button>
                    {rule ? (
                        <Button onClick={() => submit(false)} disabled={save.isPending} data-testid="mem-rule-save">
                            {t("mem.rules.save")}
                        </Button>
                    ) : (
                        <>
                            <Button variant="secondary" onClick={() => submit(false)} disabled={save.isPending} data-testid="mem-rule-draft">
                                {t("mem.rules.save_draft")}
                            </Button>
                            <Button onClick={() => submit(true)} disabled={save.isPending} data-testid="mem-rule-schedule">
                                {t("mem.rules.save_schedule")}
                            </Button>
                        </>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

// ---------------------------------------------------------------------------
// Force update baseline (APP_CONTROL)

export const BaselineForm: React.FC<{ config: MemAdminConfigView; canEdit: boolean }> = ({ config, canEdit }) => {
    const { t } = useTranslation();
    const qc = useQueryClient();
    const after = useAfterWrite();
    // Shows the server's values (live updates, conflicts) until the admin starts editing
    const [edits, setEdits] = useState<MemBaselineForm | null>(null);
    const form = edits ?? memBaselineFormFrom(config);
    const [reason, setReason] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [confirm, setConfirm] = useState(false);
    const affected = memForceUpdateAffectsAllBuilds(form);
    const platforms = affected.map((p) => (p === "android" ? "Android" : "iOS")).join(", ");

    const save = useMutation({
        mutationFn: () => memApi.updateBaseline(config.appKey, memBaselineChanges(config, form), config.configVersion, reason),
        onSuccess: (r) => {
            after(r, t("mem.saved"));
            setEdits(null);
            setReason("");
            setConfirm(false);
        },
        onError: (err) => {
            setConfirm(false);
            const msg = handleMemWriteError(err, qc);
            if (msg === t("mem.conflict")) setEdits(null);
            setError(msg);
        },
    });

    return (
        <div className="space-y-4">
            <Notice tone="warning" title={t("mem.force_update.limitation_title")} text={t("mem.force_update.limitation_body")} />
            <p className="text-sm text-muted-foreground">{t("mem.force_update.explain")}</p>
            {affected.length ? <Notice tone="error" text={t("mem.force_update.affects_all", { platforms })} /> : null}
            <div className="grid gap-4 sm:grid-cols-2">
                {MEM_ADMIN_BASELINE_FIELDS.map((k) => (
                    <div key={k} className="space-y-1">
                        <Label htmlFor={`mem-base-${k}`}>{t(`mem.fields.${snake(k)}`)}</Label>
                        <Input
                            id={`mem-base-${k}`}
                            dir="ltr"
                            value={form[k]}
                            disabled={!canEdit}
                            placeholder={t("mem.force_update.not_set")}
                            onChange={(e) => setEdits({ ...form, [k]: e.target.value })}
                        />
                    </div>
                ))}
            </div>
            <p className="text-xs text-muted-foreground">{t("mem.force_update.web_note")}</p>
            {canEdit ? (
                <>
                    <div className="space-y-1">
                        <Label htmlFor="mem-base-reason">{t("mem.fields.reason")}</Label>
                        <Input id="mem-base-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                    </div>
                    <ErrorText error={error} />
                    <Button
                        onClick={() => {
                            setError(null);
                            if (affected.length) setConfirm(true);
                            else save.mutate();
                        }}
                        disabled={save.isPending}
                        data-testid="mem-baseline-save"
                    >
                        {t("common.save")}
                    </Button>
                </>
            ) : (
                <p className="text-sm text-muted-foreground">{t("mem.read_only_control")}</p>
            )}
            <ConfirmDialog
                open={confirm}
                title={t("mem.force_update.confirm_title")}
                body={t("mem.force_update.confirm_body", { platforms })}
                confirmLabel={t("common.save")}
                destructive
                busy={save.isPending}
                onConfirm={() => save.mutate()}
                onClose={() => setConfirm(false)}
            />
        </div>
    );
};
