import {
  CONSENT_MODE_DENIED,
  clearAccessibleAdsCookies,
  hasAdsMeasurementConsent,
  type StoredConsent,
} from "@/lib/consent";
import {
  applyConsentMode,
  canLoadGoogleAdsTag,
  dropPendingGoogleAdsConversions,
  flushPendingGoogleAdsConversions,
  setGoogleAdsCollectionDisabled,
  setGoogleAdsTagLoadFailed,
  setGoogleAdsTagReady,
  type GoogleAdsClientConfig,
  type GoogleAdsGtag,
} from "@/lib/google-ads";
import { GOOGLE_ADS_ID } from "@/lib/google-ads-ids";
import type { GoogleAdsServerRuntime } from "@/lib/google-ads-server";

export const GOOGLE_ADS_SCRIPT_ID = "havenly-google-ads-gtag";

type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

export type GoogleAdsTagScript = {
  id: string;
  async: boolean;
  src: string;
  dataset: { loaded?: string };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  remove(): void;
};

export type GoogleAdsTagHost = {
  now(): number;
  setTimeout(handler: () => void, delayMs: number): number;
  clearTimeout(id: number): void;
  hostname(): string;
  cookieHeader(): string;
  expireCookie(assignment: string): void;
  getConsent(): StoredConsent | null;
  getStorage(): StorageLike | null;
  getConfig(): GoogleAdsClientConfig;
  getGtag(): GoogleAdsGtag | null;
  ensureGtagStub(): void;
  disableCollection(disabled: boolean): void;
  getScript(): GoogleAdsTagScript | null;
  createScript(): GoogleAdsTagScript;
  appendScript(script: GoogleAdsTagScript): void;
  reloadDocument(): void;
};

export type GoogleAdsTagSession = {
  sync(): void;
  onStorage(key: string | null): void;
  dispose(): void;
};

let documentConfigured = false;
let documentConfiguring = false;
let documentTagLoadStarted = false;
let documentReloadRequested = false;

export function resetGoogleAdsTagLifecycleForTests(): void {
  documentConfigured = false;
  documentConfiguring = false;
  documentTagLoadStarted = false;
  documentReloadRequested = false;
}

export function startGoogleAdsTagLifecycle(input: {
  server: GoogleAdsServerRuntime;
  host: GoogleAdsTagHost;
}): GoogleAdsTagSession {
  let cancelled = false;

  function runtimeInput() {
    return {
      vercelProduction: input.server.vercelProduction,
      demoBlocked: input.server.demoBlocked,
      hostname: input.host.hostname(),
      config: input.host.getConfig(),
      consent: input.host.getConsent(),
      storage: input.host.getStorage(),
    };
  }

  function adsAllowed(): boolean {
    const runtime = runtimeInput();
    return (
      canLoadGoogleAdsTag(runtime) && hasAdsMeasurementConsent(runtime.consent)
    );
  }

  function denyAdsTracking() {
    // Disable collection before any consent update so Google sees the stop first.
    input.host.disableCollection(true);
    setGoogleAdsCollectionDisabled(true);
    setGoogleAdsTagReady(false);
    dropPendingGoogleAdsConversions();
    applyConsentMode(input.host.getGtag(), "denied");
    documentConfiguring = false;
    try {
      input.host.getScript()?.remove();
    } catch {
      // Script removal is best-effort; ga-disable still stops collection.
    }
    try {
      clearAccessibleAdsCookies(
        input.host.cookieHeader(),
        (assignment) => {
          input.host.expireCookie(assignment);
        },
        input.host.hostname(),
      );
    } catch {
      // Cookie cleanup is best-effort.
    }
    if (documentTagLoadStarted && !documentReloadRequested) {
      documentReloadRequested = true;
      try {
        input.host.reloadDocument();
      } catch {
        // Reload is best-effort after collection is already blocked.
      }
    }
  }

  function configureOnce() {
    if (documentConfigured || documentConfiguring) return;
    documentConfiguring = true;
    try {
      input.host.getGtag()?.("js", new Date());
      input.host.getGtag()?.("config", GOOGLE_ADS_ID, { send_page_view: false });
      documentConfigured = true;
    } catch (error) {
      documentConfiguring = false;
      throw error;
    }
    documentConfiguring = false;
  }

  function onTagReady() {
    if (cancelled) return;
    if (!adsAllowed()) {
      denyAdsTracking();
      return;
    }
    input.host.disableCollection(false);
    setGoogleAdsCollectionDisabled(false);
    applyConsentMode(input.host.getGtag(), "granted");
    try {
      configureOnce();
    } catch {
      setGoogleAdsTagLoadFailed(true);
      dropPendingGoogleAdsConversions();
      return;
    }
    setGoogleAdsTagReady(true);
    const runtime = runtimeInput();
    flushPendingGoogleAdsConversions({
      runtime,
      storage: runtime.storage,
      gtag: input.host.getGtag(),
    });
  }

  function bindScript(script: GoogleAdsTagScript) {
    script.onload = () => {
      script.dataset.loaded = "1";
      onTagReady();
    };
    script.onerror = () => {
      setGoogleAdsTagLoadFailed(true);
      dropPendingGoogleAdsConversions();
    };
  }

  function sync() {
    if (cancelled) return;
    try {
      input.host.ensureGtagStub();
      if (!adsAllowed()) {
        denyAdsTracking();
        return;
      }

      input.host.disableCollection(false);
      setGoogleAdsCollectionDisabled(false);
      applyConsentMode(input.host.getGtag(), "granted");

      const existing = input.host.getScript();
      if (existing) {
        documentTagLoadStarted = true;
        bindScript(existing);
        if (existing.dataset.loaded === "1") onTagReady();
        return;
      }

      const script = input.host.createScript();
      script.id = GOOGLE_ADS_SCRIPT_ID;
      script.async = true;
      script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(GOOGLE_ADS_ID)}`;
      bindScript(script);
      input.host.appendScript(script);
      documentTagLoadStarted = true;
    } catch {
      denyAdsTracking();
    }
  }

  function onStorage(key: string | null) {
    void key;
    // Consent no longer lives in localStorage. Ignore storage events.
  }

  function dispose() {
    cancelled = true;
  }

  return { sync, onStorage, dispose };
}

export function ensureBrowserGtagStub(target: Window): void {
  target.dataLayer = target.dataLayer || [];
  if (typeof target.gtag !== "function") {
    target.gtag = function gtag() {
      // gtag.js consumes the Arguments object, not a rest-parameter array.
      // eslint-disable-next-line prefer-rest-params
      target.dataLayer?.push(arguments);
    };
  }
  if (!target.__havenlyConsentDefault) {
    target.gtag("consent", "default", { ...CONSENT_MODE_DENIED });
    target.__havenlyConsentDefault = true;
  }
}
