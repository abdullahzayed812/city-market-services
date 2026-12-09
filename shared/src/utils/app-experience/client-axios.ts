// Axios integration for App Experience (MEM P1-18.3), platform-neutral: typed structurally,
// so neither this package nor its callers need axios types here.
//
//   request:  adds the informational X-App-Key / X-Platform / X-App-Version headers (current key,
//             so the Courier app's COURIER → FREE_COURIER switch is reflected at once)
//   response: HTTP 503 with message "app_unavailable" → controller refresh (throttled) and the
//             error's body message replaced with localized text, so the app's existing error
//             display shows it. The stable code stays in body.code and error.appUnavailable.
//             Every other error passes through unchanged.

import { buildAppExperienceHeaders } from "./client-config.js";
import { appExperienceText } from "./client-text.js";
import type { AppExperienceController } from "./client-controller.js";

export interface AxiosLikeHeaders {
  set?: (name: string, value: string) => unknown;
  [name: string]: unknown;
}

export interface AxiosLikeInstance {
  interceptors: {
    request: { use(onFulfilled: (config: any) => any, onRejected?: (error: any) => any): number };
    response: { use(onFulfilled: ((response: any) => any) | null | undefined, onRejected?: (error: any) => any): number };
  };
}

export interface AttachAxiosOptions {
  /** Current UI language ("ar" / "en"); used for the localized app_unavailable text. */
  getLanguage?: () => string | null | undefined;
  /** Set false to skip the X-App-* request headers (default true). */
  headers?: boolean;
}

export function attachAppExperienceToAxios(instance: AxiosLikeInstance, controller: AppExperienceController, opts: AttachAxiosOptions = {}): void {
  if (opts.headers !== false) {
    instance.interceptors.request.use((config: { headers?: AxiosLikeHeaders }) => {
      const h = buildAppExperienceHeaders({ appKey: controller.getAppKey(), platform: controller.getPlatform(), version: controller.getVersion() });
      if (!config.headers) config.headers = {};
      const headers = config.headers;
      for (const [k, v] of Object.entries(h)) {
        if (typeof headers.set === "function") headers.set(k, v);
        else headers[k] = v;
      }
      return config;
    });
  }
  instance.interceptors.response.use(undefined, (error: any) => {
    const res = error?.response;
    if (res && controller.handleApiResponse(res.status, res.data)) {
      const text = appExperienceText(opts.getLanguage?.()).appUnavailable;
      res.data = { ...(res.data as object), code: "app_unavailable", message: text };
      error.appUnavailable = true;
      error.message = text;
    }
    return Promise.reject(error);
  });
}

/** True for an error that the interceptor above recognised as 503 app_unavailable. */
export const isAppUnavailableError = (error: unknown): boolean =>
  !!error && typeof error === "object" && ((error as { appUnavailable?: boolean }).appUnavailable === true ||
    ((error as any).response?.status === 503 && ((error as any).response?.data?.code === "app_unavailable" || (error as any).response?.data?.message === "app_unavailable")));
