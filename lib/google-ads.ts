import {
  consentModeForDecision,
  hasAdsMeasurementConsent,
  readEffectiveConsent,
  type StoredConsent,
} from "@/lib/consent";
import {
  GOOGLE_ADS_ALLOWED_HOSTS,
  GOOGLE_ADS_CONVERSION_CURRENCY,
  GOOGLE_ADS_CONVERSION_LABEL,
  GOOGLE_ADS_CONVERSION_VALUE,
  GOOGLE_ADS_DEDUPE_PREFIX,
  GOOGLE_ADS_ID,
  GOOGLE_ADS_SEND_TO,
} from "@/lib/google-ads-ids";
import { isPublicDemoClient } from "@/lib/public-demo";

export type GoogleAdsClientConfig = {
  enabled: boolean;
  adsId: string;
  conversionLabel: string;
  sendTo: string;
};

export type GoogleAdsRuntimeInput = {
  vercelProduction: boolean;
  demoBlocked: boolean;
  hostname: string;
  config: GoogleAdsClientConfig;
  consent: StoredConsent | null;
};

export type GoogleAdsGtag = (...args: unknown[]) => void;

type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

const memoryQueued = new Set<string>();
const memoryInFlight = new Set<string>();
let tagReady = false;
let tagLoadFailed = false;
let pendingOrderRefs: string[] = [];

export function readGoogleAdsClientConfig(
  env?: Record<string, string | undefined>,
): GoogleAdsClientConfig {
  if (env) {
    const enabled = env.NEXT_PUBLIC_GOOGLE_ADS_ENABLED === "true";
    const adsId = env.NEXT_PUBLIC_GOOGLE_ADS_ID?.trim() ?? "";
    const conversionLabel = env.NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL?.trim() ?? "";
    const sendTo = adsId && conversionLabel ? `${adsId}/${conversionLabel}` : "";
    return { enabled, adsId, conversionLabel, sendTo };
  }
  // Direct process.env.NEXT_PUBLIC_* reads so Next.js can inline them into the client bundle.
  const enabled = process.env.NEXT_PUBLIC_GOOGLE_ADS_ENABLED === "true";
  const adsId = process.env.NEXT_PUBLIC_GOOGLE_ADS_ID?.trim() ?? "";
  const conversionLabel =
    process.env.NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL?.trim() ?? "";
  const sendTo = adsId && conversionLabel ? `${adsId}/${conversionLabel}` : "";
  return { enabled, adsId, conversionLabel, sendTo };
}

export function googleAdsDisableProperty(): string {
  return `ga-disable-${GOOGLE_ADS_ID}`;
}

export function isGoogleAdsConfigValid(config: GoogleAdsClientConfig): boolean {
  return (
    config.enabled &&
    config.adsId === GOOGLE_ADS_ID &&
    config.conversionLabel === GOOGLE_ADS_CONVERSION_LABEL &&
    config.sendTo === GOOGLE_ADS_SEND_TO
  );
}

export function isAllowedAdsHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return (GOOGLE_ADS_ALLOWED_HOSTS as readonly string[]).includes(host);
}

export function canUseGoogleAdsRuntime(input: GoogleAdsRuntimeInput): boolean {
  if (!input.vercelProduction) return false;
  if (input.demoBlocked) return false;
  if (isPublicDemoClient()) return false;
  if (!isGoogleAdsConfigValid(input.config)) return false;
  if (!isAllowedAdsHostname(input.hostname)) return false;
  if (!hasAdsMeasurementConsent(input.consent)) return false;
  return true;
}

export function canLoadGoogleAdsTag(
  input: Omit<GoogleAdsRuntimeInput, "consent"> & { consent: StoredConsent | null },
): boolean {
  return canUseGoogleAdsRuntime(input);
}

export function dedupeStorageKey(orderRef: string): string {
  return `${GOOGLE_ADS_DEDUPE_PREFIX}${orderRef}`;
}

export function isRealOrderRef(orderRef: string): boolean {
  const ref = orderRef.trim();
  if (!ref) return false;
  if (ref.startsWith("DEMO-")) return false;
  return /^HV-[A-Z0-9]+$/i.test(ref);
}

export function buildConversionPayload(orderRef: string): {
  send_to: string;
  value: number;
  currency: string;
  transaction_id: string;
} {
  return {
    send_to: GOOGLE_ADS_SEND_TO,
    value: GOOGLE_ADS_CONVERSION_VALUE,
    currency: GOOGLE_ADS_CONVERSION_CURRENCY,
    transaction_id: orderRef,
  };
}

export function payloadContainsNoPii(payload: Record<string, unknown>): boolean {
  const allowed = new Set(["send_to", "value", "currency", "transaction_id"]);
  return Object.keys(payload).every((key) => allowed.has(key));
}

export function setGoogleAdsTagReady(ready: boolean): void {
  tagReady = ready;
  if (ready) tagLoadFailed = false;
}

export function setGoogleAdsTagLoadFailed(failed: boolean): void {
  tagLoadFailed = failed;
  if (failed) tagReady = false;
}

export function isGoogleAdsTagReady(): boolean {
  return tagReady && !tagLoadFailed;
}

export function resetGoogleAdsClientStateForTests(): void {
  memoryQueued.clear();
  memoryInFlight.clear();
  pendingOrderRefs = [];
  tagReady = false;
  tagLoadFailed = false;
}

function alreadyQueued(orderRef: string, storage: StorageLike | null): boolean {
  if (memoryQueued.has(orderRef)) return true;
  if (!storage) return false;
  try {
    return storage.getItem(dedupeStorageKey(orderRef)) === "queued";
  } catch {
    return false;
  }
}

function markQueued(orderRef: string, storage: StorageLike | null): void {
  memoryQueued.add(orderRef);
  if (!storage) return;
  try {
    storage.setItem(dedupeStorageKey(orderRef), "queued");
  } catch {
    // Persistence unavailable — in-memory mark still prevents same-tab repeats.
  }
}

function enqueueGtagConversion(
  gtag: GoogleAdsGtag,
  orderRef: string,
): boolean {
  try {
    gtag("event", "conversion", buildConversionPayload(orderRef));
    return true;
  } catch {
    return false;
  }
}

export type ReportConversionInput = {
  orderRef: string;
  orderId?: string;
  runtime: GoogleAdsRuntimeInput;
  storage: StorageLike | null;
  gtag: GoogleAdsGtag | null;
};

export type ReportConversionResult =
  | { status: "queued" }
  | { status: "skipped"; reason: string }
  | { status: "pending" };

/**
 * Queue a lead conversion after a confirmed API save.
 * Marks dedupe only after gtag('event') was invoked.
 * Does not guarantee network delivery.
 */
export function reportGoogleAdsLeadConversion(
  input: ReportConversionInput,
): ReportConversionResult {
  try {
    const orderRef = input.orderRef.trim();
    if (!isRealOrderRef(orderRef)) {
      return { status: "skipped", reason: "invalid-order-ref" };
    }
    if (!input.orderId?.trim()) {
      return { status: "skipped", reason: "missing-order-id" };
    }
    if (!canUseGoogleAdsRuntime(input.runtime)) {
      return { status: "skipped", reason: "runtime-denied" };
    }
    if (alreadyQueued(orderRef, input.storage) || memoryInFlight.has(orderRef)) {
      return { status: "skipped", reason: "duplicate" };
    }

    if (!isGoogleAdsTagReady() || !input.gtag) {
      if (!pendingOrderRefs.includes(orderRef)) pendingOrderRefs.push(orderRef);
      return { status: "pending" };
    }

    memoryInFlight.add(orderRef);
    const queued = enqueueGtagConversion(input.gtag, orderRef);
    memoryInFlight.delete(orderRef);
    if (!queued) {
      return { status: "skipped", reason: "gtag-failed" };
    }
    markQueued(orderRef, input.storage);
    return { status: "queued" };
  } catch {
    return { status: "skipped", reason: "analytics-error" };
  }
}

export function flushPendingGoogleAdsConversions(input: {
  runtime: GoogleAdsRuntimeInput;
  storage: StorageLike | null;
  gtag: GoogleAdsGtag | null;
}): void {
  const pending = pendingOrderRefs;
  pendingOrderRefs = [];
  for (const orderRef of pending) {
    reportGoogleAdsLeadConversion({
      orderRef,
      orderId: "pending",
      runtime: input.runtime,
      storage: input.storage,
      gtag: input.gtag,
    });
  }
}

export function dropPendingGoogleAdsConversions(): void {
  pendingOrderRefs = [];
}

export function applyConsentMode(
  gtag: GoogleAdsGtag | null,
  decision: "granted" | "denied" | null,
): void {
  if (!gtag) return;
  try {
    gtag("consent", "update", consentModeForDecision(decision));
  } catch {
    // Consent update must never break the page.
  }
}

export function readBrowserConsent(): StoredConsent | null {
  if (typeof window === "undefined") return null;
  return readEffectiveConsent();
}

export function setGoogleAdsCollectionDisabled(
  disabled: boolean,
  target: Record<string, unknown> | null | undefined = typeof window === "undefined"
    ? null
    : (window as unknown as Record<string, unknown>),
): void {
  if (!target) return;
  target[googleAdsDisableProperty()] = disabled;
}

export function isGoogleAdsCollectionDisabled(
  target: Record<string, unknown> | null | undefined = typeof window === "undefined"
    ? null
    : (window as unknown as Record<string, unknown>),
): boolean {
  if (!target) return true;
  return target[googleAdsDisableProperty()] === true;
}
