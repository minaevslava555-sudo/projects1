export const CONSENT_STORAGE_KEY = "havenly.consent.v1";

export type ConsentDecision = "granted" | "denied";

export type StoredConsent = {
  version: 1;
  decidedAt: string;
  adsMeasurement: ConsentDecision;
};

export type ConsentModeState = {
  ad_storage: ConsentDecision;
  analytics_storage: ConsentDecision;
  ad_user_data: ConsentDecision;
  ad_personalization: ConsentDecision;
};

export const CONSENT_MODE_DENIED: ConsentModeState = {
  ad_storage: "denied",
  analytics_storage: "denied",
  ad_user_data: "denied",
  ad_personalization: "denied",
};

/** Ads measurement only. analytics_storage and ad_personalization stay denied. */
export const CONSENT_MODE_ADS_GRANTED: ConsentModeState = {
  ad_storage: "granted",
  analytics_storage: "denied",
  ad_user_data: "granted",
  ad_personalization: "denied",
};

export function parseStoredConsent(
  raw: string | null | undefined,
): StoredConsent | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const data = JSON.parse(raw) as Partial<StoredConsent>;
    if (data.version !== 1) return null;
    if (data.adsMeasurement !== "granted" && data.adsMeasurement !== "denied") {
      return null;
    }
    if (typeof data.decidedAt !== "string" || !data.decidedAt.trim()) return null;
    if (!Number.isFinite(Date.parse(data.decidedAt))) return null;
    return {
      version: 1,
      decidedAt: data.decidedAt,
      adsMeasurement: data.adsMeasurement,
    };
  } catch {
    return null;
  }
}

export function serializeConsent(
  adsMeasurement: ConsentDecision,
  decidedAt: Date = new Date(),
): string {
  const payload: StoredConsent = {
    version: 1,
    decidedAt: decidedAt.toISOString(),
    adsMeasurement,
  };
  return JSON.stringify(payload);
}

export function consentModeForDecision(
  decision: ConsentDecision | null,
): ConsentModeState {
  return decision === "granted" ? CONSENT_MODE_ADS_GRANTED : CONSENT_MODE_DENIED;
}

export function hasAdsMeasurementConsent(
  stored: StoredConsent | null,
): boolean {
  return stored?.adsMeasurement === "granted";
}

type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

/** Accessing window.localStorage itself can throw SecurityError. */
export function getBrowserLocalStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

let documentConsent: StoredConsent | null = null;

export function resetConsentSessionForTests(): void {
  documentConsent = null;
}

/** Consent lives only in the current document. Reload and a new tab start denied. */
export function readEffectiveConsent(): StoredConsent | null {
  return documentConsent;
}

export function persistConsentDecision(
  adsMeasurement: ConsentDecision,
  decidedAt: Date = new Date(),
): boolean {
  documentConsent = {
    version: 1,
    decidedAt: decidedAt.toISOString(),
    adsMeasurement,
  };
  return true;
}

export const ADS_COOKIE_NAME_PREFIXES = [
  "_gcl_",
  "_gac_",
  "_gat",
  "_gid",
  "_ga",
] as const;

export function isAdsCookieName(name: string): boolean {
  const n = name.trim();
  return ADS_COOKIE_NAME_PREFIXES.some(
    (prefix) => n === prefix || n.startsWith(prefix),
  );
}

/** Best-effort deletion of JS-accessible advertising cookies. HttpOnly cookies cannot be cleared here. */
export function clearAccessibleAdsCookies(
  cookieHeader: string,
  expireCookie: (assignment: string) => void,
  hostname: string,
): void {
  const parts = cookieHeader.split(";");
  const host = hostname.trim().toLowerCase();
  const domains = ["", host, host.startsWith("www.") ? host.slice(4) : `.${host}`];
  for (const part of parts) {
    const name = part.split("=")[0]?.trim() ?? "";
    if (!name || !isAdsCookieName(name)) continue;
    for (const domain of domains) {
      const domainAttr = domain ? `;domain=${domain}` : "";
      expireCookie(`${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/${domainAttr}`);
    }
  }
}
