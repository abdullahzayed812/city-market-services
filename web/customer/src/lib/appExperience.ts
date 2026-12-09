import { useSyncExternalStore } from 'react';
import { AppExperienceKey, type AppExperienceSnapshot } from '@city-market/shared';
import { createWebAppExperience } from '@city-market/shared/web';
import { API_BASE_URL } from '@/lib/server-config';

// App Experience (MEM P1-18.8): the Customer web app's config store. Started in main.tsx; the
// gate (components/AppExperienceGate.tsx) renders it. Polls every 5 min while the tab is
// visible, refreshes when it becomes visible / goes online / on APP_CONFIG_CHANGED / on a 503
// app_unavailable, and fails open (NORMAL) after at most 2 s at startup.
export const webAppExperience = createWebAppExperience({
  appKey: AppExperienceKey.CUSTOMER,
  apiBaseUrl: API_BASE_URL,
});
export const appExperience = webAppExperience.controller;

/** Paths that stay usable for existing work while the app is blocked with allowActiveWork. */
export const ACTIVE_WORK_PATHS: readonly string[] = ['/orders', '/orders/:orderId', '/orders/:orderId/proposals'];
/** Where "continue current work" goes. */
export const ACTIVE_WORK_HOME = '/orders';

export const useAppExperience = (): AppExperienceSnapshot =>
  useSyncExternalStore(appExperience.subscribe, appExperience.getSnapshot, appExperience.getSnapshot);
