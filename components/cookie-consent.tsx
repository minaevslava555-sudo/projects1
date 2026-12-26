"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useSyncExternalStore } from "react";
import {
  hasUnfinishedBooking,
  subscribeBookingUiState,
} from "@/lib/booking-ui-state";
import {
  hasAdsMeasurementConsent,
  persistConsentDecision,
  readEffectiveConsent,
} from "@/lib/consent";
import { setGoogleAdsCollectionDisabled } from "@/lib/google-ads";

export const CONSENT_CHANGED_EVENT = "havenly-consent-changed";
export const CONSENT_OPEN_EVENT = "havenly-consent-open";

let forceOpen = false;
const listeners = new Set<() => void>();

function emitConsentStore() {
  for (const listener of listeners) listener();
}

function subscribeConsent(onStoreChange: () => void) {
  listeners.add(onStoreChange);
  window.addEventListener(CONSENT_CHANGED_EVENT, onStoreChange);
  window.addEventListener(CONSENT_OPEN_EVENT, onOpenConsent);
  const unsubscribeBooking = subscribeBookingUiState(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
    window.removeEventListener(CONSENT_CHANGED_EVENT, onStoreChange);
    window.removeEventListener(CONSENT_OPEN_EVENT, onOpenConsent);
    unsubscribeBooking();
  };
}

function onOpenConsent() {
  forceOpen = true;
  emitConsentStore();
}

function consentBannerVisible(): boolean {
  if (forceOpen) return true;
  try {
    return readEffectiveConsent() === null;
  } catch {
    return true;
  }
}

function consentBannerHiddenOnServer(): boolean {
  return false;
}

function unfinishedBookingOnServer(): boolean {
  return false;
}

function notifyConsentChanged() {
  window.dispatchEvent(new Event(CONSENT_CHANGED_EVENT));
}

export default function CookieConsent() {
  const t = useTranslations("Consent");
  const visible = useSyncExternalStore(
    subscribeConsent,
    consentBannerVisible,
    consentBannerHiddenOnServer,
  );
  const unfinishedBooking = useSyncExternalStore(
    subscribeConsent,
    hasUnfinishedBooking,
    unfinishedBookingOnServer,
  );

  useEffect(() => {
    if (!visible) {
      document.body.style.paddingBottom = "";
      document.documentElement.style.scrollPaddingBottom = "";
      return;
    }
    const banner = document.querySelector(".havenly-consent");
    const apply = () => {
      const height = Math.ceil(banner?.getBoundingClientRect().height ?? 0);
      document.body.style.paddingBottom = `${height}px`;
      document.documentElement.style.scrollPaddingBottom = `${height}px`;
    };
    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      document.body.style.paddingBottom = "";
      document.documentElement.style.scrollPaddingBottom = "";
    };
  }, [visible, unfinishedBooking]);

  function decide(adsMeasurement: "granted" | "denied") {
    if (adsMeasurement === "denied") {
      setGoogleAdsCollectionDisabled(true);
    }
    persistConsentDecision(adsMeasurement);
    const stored = readEffectiveConsent();
    if (adsMeasurement === "granted" && stored?.adsMeasurement !== "granted") {
      forceOpen = true;
    } else {
      forceOpen = false;
    }
    notifyConsentChanged();
    emitConsentStore();
  }

  if (!visible) return null;

  const describedBy = unfinishedBooking
    ? "havenly-consent-body havenly-consent-booking-warning"
    : "havenly-consent-body";

  return (
    <div
      className="havenly-consent fixed inset-x-0 bottom-0 z-[60] border-t border-[#d9d2c6] bg-[#f7f5f0] px-4 py-4 text-[#1b2521] shadow-[0_-8px_24px_rgba(27,37,33,0.12)] sm:px-6"
      role="dialog"
      aria-labelledby="havenly-consent-title"
      aria-describedby={describedBy}
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="max-w-3xl">
          <p id="havenly-consent-title" className="text-sm font-semibold">
            {t("title")}
          </p>
          <p id="havenly-consent-body" className="mt-2 text-sm leading-relaxed text-[#1b2521]">
            {t("body")}{" "}
            <Link href="/cookies" className="underline underline-offset-2">
              {t("cookiesLink")}
            </Link>
            {" · "}
            <Link href="/privacy" className="underline underline-offset-2">
              {t("privacyLink")}
            </Link>
          </p>
          {unfinishedBooking ? (
            <p
              id="havenly-consent-booking-warning"
              className="mt-2 text-sm leading-relaxed text-[#1b2521]"
            >
              {t("bookingReloadWarning")}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
          <button
            type="button"
            onClick={() => decide("denied")}
            className="inline-flex min-h-11 items-center justify-center border border-[#34483d] px-4 py-2.5 text-sm font-semibold text-[#34483d]"
          >
            {t("reject")}
          </button>
          <button
            type="button"
            onClick={() => decide("granted")}
            className="inline-flex min-h-11 items-center justify-center border border-[#34483d] px-4 py-2.5 text-sm font-semibold text-[#34483d]"
          >
            {t("accept")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function openCookieConsent() {
  window.dispatchEvent(new Event(CONSENT_OPEN_EVENT));
}

export function currentAdsConsentGranted(): boolean {
  return hasAdsMeasurementConsent(readEffectiveConsent());
}
