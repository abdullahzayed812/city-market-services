import { useEffect, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  Briefcase,
  Download,
  ExternalLink,
  Info,
  Megaphone,
  RefreshCw,
  Rocket,
  TriangleAlert,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  appExperienceText,
  appExperienceTextDirection,
  countdownParts,
  decideGate,
  formatCountdown,
  localizeAnnouncement,
  localizeGateContent,
  normalizeAppExperienceLanguage,
  toEpochMillis,
  type AppExperienceLanguage,
  type AppExperienceView,
  type PublicAppConfigAnnouncement,
} from '@city-market/shared';
import { Button } from '@/components/ui/Button';
import { ACTIVE_WORK_HOME, ACTIVE_WORK_PATHS, appExperience, useAppExperience } from '@/lib/appExperience';

// App Experience gate (MEM P1-18.8). Rules come from @city-market/shared; this only renders.
//   not blocking                         → the app (+ announcement banner when visible)
//   blocking, on an active-work path     → the app + a "limited" notice (allowActiveWork only)
//   blocking elsewhere                   → full-page screen; the app stays mounted but hidden
//                                          and inert, so in-progress state survives

const ICONS: Record<string, LucideIcon> = { MAINTENANCE: Wrench, COMING_SOON: Rocket, FORCE_UPDATE: Download, EMERGENCY: TriangleAlert };

const useNow = (enabled: boolean) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [enabled]);
  return now;
};

const formatInstant = (ms: number, lang: AppExperienceLanguage) => {
  try {
    return new Date(ms).toLocaleString(lang === 'ar' ? 'ar-EG' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return new Date(ms).toISOString();
  }
};

const openExternal = (url: string) => window.open(url, '_blank', 'noopener,noreferrer');

export function AppExperienceScreen({
  view,
  lang,
  fetching,
  onRetry,
  onOpenActiveWork,
}: {
  view: AppExperienceView;
  lang: AppExperienceLanguage;
  fetching: boolean;
  onRetry: () => void;
  onOpenActiveWork?: () => void;
}) {
  const t = appExperienceText(lang);
  const c = localizeGateContent(view, lang);
  const target = view.gate === 'COMING_SOON' ? toEpochMillis(c.countdownTo) : null;
  const now = useNow(target !== null);
  const parts = countdownParts(target, now);
  const Icon = ICONS[view.emergency ? 'EMERGENCY' : view.gate] ?? Info;
  const storeUrl = view.gate === 'FORCE_UPDATE' ? view.forceUpdate?.storeUrl ?? null : null;
  return (
    <main
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="app-experience-title"
      dir={appExperienceTextDirection(lang)}
      lang={lang}
      data-testid="app-experience-screen"
      className="fixed inset-0 z-[100] flex items-center justify-center overflow-y-auto bg-background p-6"
    >
      <div className="flex w-full max-w-md flex-col items-center gap-4 text-center">
        <div className={`flex h-20 w-20 items-center justify-center rounded-full ${view.emergency ? 'bg-red-50 text-red-600' : 'bg-primary/10 text-primary'}`}>
          <Icon className="h-9 w-9" aria-hidden="true" />
        </div>
        {c.imageUrl ? <img src={c.imageUrl} alt="" className="max-h-40 w-full rounded-xl object-contain" /> : null}
        <h1 id="app-experience-title" className="text-2xl font-bold">
          {c.title}
        </h1>
        <p className="text-muted-foreground whitespace-pre-line" data-testid="app-experience-body">
          {c.body}
        </p>
        {parts ? (
          <p className="rounded-full bg-primary/10 px-4 py-1 text-sm font-semibold text-primary" data-testid="app-experience-countdown">
            {`${t.startsIn} ${formatCountdown(parts, lang)}`}
          </p>
        ) : null}
        {view.endsAt !== null && view.gate !== 'FORCE_UPDATE' ? (
          <p className="text-sm text-muted-foreground" data-testid="app-experience-ends-at">
            {`${t.endsAt}: ${formatInstant(view.endsAt, lang)}`}
          </p>
        ) : null}
        <div className="mt-2 flex w-full flex-col gap-2">
          {storeUrl ? (
            <Button onClick={() => openExternal(storeUrl)}>
              <Download className="h-4 w-4" aria-hidden="true" /> {t.updateButton}
            </Button>
          ) : null}
          {c.ctaUrl && c.ctaLabel ? (
            <Button variant="outline" onClick={() => openExternal(c.ctaUrl!)}>
              <ExternalLink className="h-4 w-4" aria-hidden="true" /> {c.ctaLabel}
            </Button>
          ) : null}
          {onOpenActiveWork ? (
            <Button variant="outline" onClick={onOpenActiveWork}>
              <Briefcase className="h-4 w-4" aria-hidden="true" /> {t.openActiveWork}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onRetry} disabled={fetching}>
            <RefreshCw className={`h-4 w-4 ${fetching ? 'animate-spin' : ''}`} aria-hidden="true" /> {t.retry}
          </Button>
        </div>
      </div>
    </main>
  );
}

export function AppExperienceBanner({
  announcement,
  lang,
  onDismiss,
}: {
  announcement: PublicAppConfigAnnouncement;
  lang: AppExperienceLanguage;
  onDismiss: () => void;
}) {
  const a = localizeAnnouncement(announcement.content, lang);
  if (!a) return null;
  return (
    <div
      role="status"
      dir={appExperienceTextDirection(lang)}
      lang={lang}
      data-testid="app-experience-banner"
      className="relative z-[60] flex items-start gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900"
    >
      <Megaphone className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="flex-1">
        {a.title ? <p className="font-semibold">{a.title}</p> : null}
        {a.body ? <p>{a.body}</p> : null}
        {a.ctaUrl && a.ctaLabel ? (
          <a href={a.ctaUrl} target="_blank" rel="noopener noreferrer" className="font-semibold underline">
            {a.ctaLabel}
          </a>
        ) : null}
      </div>
      {announcement.dismissible ? (
        <button type="button" onClick={onDismiss} aria-label={appExperienceText(lang).dismiss} className="rounded p-1 hover:bg-amber-100">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function AppExperienceGate({ children, activeWorkAvailable }: { children: ReactNode; activeWorkAvailable: boolean }) {
  const snap = useAppExperience();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { i18n } = useTranslation();
  const lang = normalizeAppExperienceLanguage(i18n.language);

  // Startup: at most 2 s (then cached or NORMAL)
  if (!snap.ready) {
    return (
      <div className="flex min-h-screen items-center justify-center" data-testid="app-experience-loading">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  const view = snap.view;
  const decision = decideGate(view, pathname, ACTIVE_WORK_PATHS);
  const showBanner = !view.blocking && view.announcement !== null;
  return (
    <>
      {showBanner ? (
        <AppExperienceBanner announcement={view.announcement!} lang={lang} onDismiss={() => appExperience.dismissAnnouncement(view.announcement!.ruleId)} />
      ) : null}
      {decision.limited ? (
        <div
          role="status"
          dir={appExperienceTextDirection(lang)}
          data-testid="app-experience-limited"
          className="relative z-[60] flex items-center gap-2 bg-amber-50 px-4 py-1.5 text-sm text-amber-800"
        >
          <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
          {appExperienceText(lang).limitedNotice}
        </div>
      ) : null}
      <div
        style={{ display: decision.blocked ? 'none' : 'contents' }}
        inert={decision.blocked}
        aria-hidden={decision.blocked || undefined}
        data-testid="app-experience-content"
      >
        {children}
      </div>
      {decision.blocked ? (
        <AppExperienceScreen
          view={view}
          lang={lang}
          fetching={snap.fetching}
          onRetry={() => void appExperience.retry()}
          onOpenActiveWork={decision.canOpenActiveWork && activeWorkAvailable ? () => navigate(ACTIVE_WORK_HOME) : undefined}
        />
      ) : null}
    </>
  );
}
