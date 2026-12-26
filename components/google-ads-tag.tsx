"use client";

import { useEffect } from "react";
import { useAdsRuntime } from "@/components/ads-runtime-provider";
import { getBrowserLocalStorage, readEffectiveConsent } from "@/lib/consent";
import {
  readGoogleAdsClientConfig,
  setGoogleAdsCollectionDisabled,
} from "@/lib/google-ads";
import {
  GOOGLE_ADS_SCRIPT_ID,
  ensureBrowserGtagStub,
  startGoogleAdsTagLifecycle,
  type GoogleAdsTagHost,
  type GoogleAdsTagScript,
} from "@/lib/google-ads-lifecycle";

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
    __havenlyConsentDefault?: boolean;
  }
}

function asTagScript(script: HTMLScriptElement): GoogleAdsTagScript {
  return script as unknown as GoogleAdsTagScript;
}

function createBrowserHost(): GoogleAdsTagHost {
  return {
    now: () => Date.now(),
    setTimeout: (handler, delayMs) => window.setTimeout(handler, delayMs),
    clearTimeout: (id) => window.clearTimeout(id),
    hostname: () => window.location.hostname,
    cookieHeader: () => document.cookie,
    expireCookie: (assignment) => {
      document.cookie = assignment;
    },
    getConsent: () => readEffectiveConsent(),
    getStorage: () => getBrowserLocalStorage(),
    reloadDocument: () => {
      window.location.reload();
    },
    getConfig: () => readGoogleAdsClientConfig(),
    getGtag: () => (typeof window.gtag === "function" ? window.gtag : null),
    ensureGtagStub: () => ensureBrowserGtagStub(window),
    disableCollection: (disabled) => {
      setGoogleAdsCollectionDisabled(disabled);
    },
    getScript: () => {
      const existing = document.getElementById(GOOGLE_ADS_SCRIPT_ID);
      return existing ? asTagScript(existing as HTMLScriptElement) : null;
    },
    createScript: () => asTagScript(document.createElement("script")),
    appendScript: (script) => {
      document.head.appendChild(script as unknown as HTMLScriptElement);
    },
  };
}

export default function GoogleAdsTag() {
  const { demoBlocked, vercelProduction } = useAdsRuntime();

  useEffect(() => {
    const host = createBrowserHost();
    const session = startGoogleAdsTagLifecycle({
      server: { demoBlocked, vercelProduction },
      host,
    });
    const onConsent = () => session.sync();
    const onVisible = () => session.sync();

    session.sync();
    window.addEventListener("havenly-consent-changed", onConsent);
    window.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      session.dispose();
      window.removeEventListener("havenly-consent-changed", onConsent);
      window.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [demoBlocked, vercelProduction]);

  return null;
}
