import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  CONSENT_MODE_ADS_GRANTED,
  CONSENT_MODE_DENIED,
  CONSENT_STORAGE_KEY,
  clearAccessibleAdsCookies,
  consentModeForDecision,
  getBrowserLocalStorage,
  hasAdsMeasurementConsent,
  parseStoredConsent,
  persistConsentDecision,
  readEffectiveConsent,
  resetConsentSessionForTests,
  serializeConsent,
} from "./consent";

function loadMessages(locale: "en" | "pt-PT") {
  const raw = readFileSync(
    path.join(process.cwd(), "messages", `${locale}.json`),
    "utf8",
  );
  return JSON.parse(raw) as {
    Consent: Record<string, string>;
    Legal: Record<string, string>;
    Faq: { items: Array<{ question: string; answer: string }> };
  };
}

test("default consent mode denies all four categories", () => {
  assert.deepEqual(CONSENT_MODE_DENIED, {
    ad_storage: "denied",
    analytics_storage: "denied",
    ad_user_data: "denied",
    ad_personalization: "denied",
  });
});

test("ads grant keeps analytics_storage and ad_personalization denied", () => {
  assert.equal(CONSENT_MODE_ADS_GRANTED.ad_storage, "granted");
  assert.equal(CONSENT_MODE_ADS_GRANTED.ad_user_data, "granted");
  assert.equal(CONSENT_MODE_ADS_GRANTED.analytics_storage, "denied");
  assert.equal(CONSENT_MODE_ADS_GRANTED.ad_personalization, "denied");
  assert.deepEqual(consentModeForDecision("granted"), CONSENT_MODE_ADS_GRANTED);
  assert.deepEqual(consentModeForDecision("denied"), CONSENT_MODE_DENIED);
  assert.deepEqual(consentModeForDecision(null), CONSENT_MODE_DENIED);
});

test("consent lasts only for the current document", () => {
  resetConsentSessionForTests();
  assert.equal(readEffectiveConsent(), null);
  persistConsentDecision("granted");
  assert.equal(readEffectiveConsent()?.adsMeasurement, "granted");
  persistConsentDecision("denied");
  assert.equal(readEffectiveConsent()?.adsMeasurement, "denied");
  resetConsentSessionForTests();
  assert.equal(readEffectiveConsent(), null);
  assert.equal(hasAdsMeasurementConsent(null), false);
});

test("legacy havenly.consent.v1 is ignored and left unwritten", () => {
  resetConsentSessionForTests();
  const granted = serializeConsent("granted");
  const store = new Map<string, string>([[CONSENT_STORAGE_KEY, granted]]);
  const storage = {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
    removeItem(key: string) {
      store.delete(key);
    },
  };
  const hadWindow = typeof window !== "undefined";
  if (!hadWindow) {
    (globalThis as { window?: typeof globalThis }).window = globalThis;
  }
  const original = Object.getOwnPropertyDescriptor(window, "localStorage");
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: storage,
  });
  try {
    assert.equal(readEffectiveConsent(), null);
    persistConsentDecision("denied");
    persistConsentDecision("granted");
    assert.equal(readEffectiveConsent()?.adsMeasurement, "granted");
    assert.equal(storage.getItem(CONSENT_STORAGE_KEY), granted);
  } finally {
    if (original) Object.defineProperty(window, "localStorage", original);
    else delete (window as { localStorage?: Storage }).localStorage;
    if (!hadWindow) {
      delete (globalThis as { window?: typeof globalThis }).window;
    }
    resetConsentSessionForTests();
  }
});

test("EN and pt-PT describe current-page consent and booking reload warning", () => {
  const en = loadMessages("en");
  const pt = loadMessages("pt-PT");
  for (const locale of [en, pt]) {
    assert.equal(locale.Legal.cookiesRetention.includes("6"), false);
    assert.ok(locale.Consent.bookingReloadWarning.length > 0);
  }
  assert.match(en.Consent.body, /current page/i);
  assert.match(en.Legal.cookiesRetention, /current page/i);
  assert.match(en.Consent.bookingReloadWarning, /reloads this page/i);
  assert.match(pt.Consent.body, /página atual/i);
  assert.match(pt.Legal.cookiesRetention, /página atual/i);
  assert.match(pt.Consent.bookingReloadWarning, /recarrega esta página/i);
});

test("FAQ and legal copy omit unconfirmed insurance and name two contractors", () => {
  const en = loadMessages("en");
  const pt = loadMessages("pt-PT");
  const enFaq = en.Faq.items[0]?.answer ?? "";
  const ptFaq = pt.Faq.items[0]?.answer ?? "";
  assert.equal(/insurance|seguro/i.test(enFaq), false);
  assert.equal(/insurance|seguro/i.test(ptFaq), false);
  assert.match(enFaq, /review the report/i);
  assert.match(ptFaq, /Analisaremos o relato/i);
  assert.match(en.Legal.brandModel, /two independent contractors/i);
  assert.match(pt.Legal.brandModel, /dois prestadores independentes/i);
  assert.equal(/insurance|seguro/i.test(en.Legal.privacyBody), false);
  assert.equal(/insurance|seguro/i.test(pt.Legal.privacyBody), false);
});

test("terms copy keeps approved commercial rules and published contractor identity", () => {
  const en = loadMessages("en");
  const pt = loadMessages("pt-PT");
  assert.match(en.Legal.termsCancel, /free/i);
  assert.match(en.Legal.termsPayment, /does not process online payments/i);
  assert.match(en.Legal.termsInvoices, /separately/i);
  assert.equal(/to be published/i.test(en.Legal.cleaningContractorSlot), false);
  assert.equal(/to be published/i.test(en.Legal.massageHandymanContractorSlot), false);
  assert.match(en.Legal.cleaningContractorSlot, /NIF \d{9}/);
  assert.match(en.Legal.massageHandymanContractorSlot, /NIF \d{9}/);
  assert.match(en.Legal.privacyContactSlot, /@gmail\.com/);
  assert.equal(en.Legal.privacyContactSlot.includes("info@"), false);
  assert.match(en.Legal.cleaningContractorSlot, /8000-378 Faro, Portugal/);
  assert.match(en.Legal.massageHandymanContractorSlot, /8000-378 Faro, Portugal/);
  assert.match(pt.Legal.termsCancel, /gratuito/i);
  assert.match(pt.Legal.termsPayment, /não processa pagamentos online/i);
  assert.equal(/a publicar/i.test(pt.Legal.cleaningContractorSlot), false);
  assert.equal(/a publicar/i.test(pt.Legal.massageHandymanContractorSlot), false);
  assert.match(pt.Legal.cleaningContractorSlot, /NIF \d{9}/);
  assert.match(pt.Legal.massageHandymanContractorSlot, /NIF \d{9}/);
  assert.match(pt.Legal.privacyContactSlot, /@gmail\.com/);
  assert.equal(pt.Legal.privacyContactSlot.includes("info@"), false);
  assert.match(pt.Legal.cleaningContractorSlot, /8000-378 Faro, Portugal/);
  assert.match(pt.Legal.massageHandymanContractorSlot, /8000-378 Faro, Portugal/);
  assert.match(en.Faq.items[2]?.answer ?? "", /does not take online payments/i);
  assert.match(pt.Faq.items[2]?.answer ?? "", /não recebe pagamentos online/i);
});

test("privacy retention and data-handling copy stay aligned in EN and pt-PT", () => {
  const en = loadMessages("en");
  const pt = loadMessages("pt-PT");
  for (const locale of [en, pt]) {
    assert.match(locale.Legal.privacyRetention, /90/);
    assert.match(locale.Legal.privacyRetention, /12/);
    assert.match(locale.Legal.privacyRetention, /30/);
    assert.equal(/automat/i.test(locale.Legal.privacyRetention), false);
    assert.equal(/automat/i.test(locale.Legal.retentionSlot), false);
    assert.equal(locale.Legal.privacyContactSlot.includes("info@"), false);
    assert.match(locale.Legal.privacyContactSlot, /@gmail\.com/);
    assert.match(locale.Legal.cleaningContractorSlot, /NIF \d{9}/);
    assert.match(locale.Legal.massageHandymanContractorSlot, /NIF \d{9}/);
    assert.match(locale.Legal.cleaningContractorSlot, /8000-378 Faro, Portugal/);
    assert.match(locale.Legal.massageHandymanContractorSlot, /8000-378 Faro, Portugal/);
  }
  assert.match(en.Legal.privacyRetention, /Incomplete requests are kept for 90 days/i);
  assert.match(en.Legal.privacyRetention, /Completed orders are kept for 12 months/i);
  assert.match(en.Legal.privacyRetention, /30 days after the order is completed/i);
  assert.match(en.Legal.retentionSlot, /applied manually/i);
  assert.match(en.Legal.controllerSlot, /first received by the Massage and Home Repairs contractor/i);
  assert.match(pt.Legal.privacyRetention, /90 dias/);
  assert.match(pt.Legal.privacyRetention, /12 meses/);
  assert.match(pt.Legal.privacyRetention, /30 dias após a conclusão/i);
  assert.match(pt.Legal.retentionSlot, /aplicados manualmente/i);
  assert.match(pt.Legal.controllerSlot, /recebidos primeiro pelo prestador de Massagem/i);
  assert.equal(en.Legal.ownerDataNeeded.includes("retention"), false);
  assert.equal(pt.Legal.ownerDataNeeded.includes("conservação"), false);
});

test("invalid stored consent payloads stay rejected by the parser", () => {
  assert.equal(parseStoredConsent("{"), null);
  assert.equal(parseStoredConsent(JSON.stringify({ version: 2 })), null);
  assert.equal(
    parseStoredConsent(serializeConsent("granted"))?.adsMeasurement,
    "granted",
  );
});

test("revoke cleanup targets advertising cookies only", () => {
  const expired: string[] = [];
  clearAccessibleAdsCookies(
    "havenly_locale=en; _gcl_au=1; session=abc",
    (assignment) => expired.push(assignment),
    "havenly.pt",
  );
  assert.ok(expired.some((row) => row.startsWith("_gcl_au=")));
  assert.equal(
    expired.some((row) => row.startsWith("havenly_locale=")),
    false,
  );
});

test("localStorage getter SecurityError is treated as missing storage", () => {
  const hadWindow = typeof window !== "undefined";
  if (!hadWindow) {
    (globalThis as { window?: typeof globalThis }).window = globalThis;
  }
  const original = Object.getOwnPropertyDescriptor(window, "localStorage");
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError");
    },
  });
  try {
    assert.equal(getBrowserLocalStorage(), null);
  } finally {
    if (original) Object.defineProperty(window, "localStorage", original);
    else delete (window as { localStorage?: Storage }).localStorage;
    if (!hadWindow) {
      delete (globalThis as { window?: typeof globalThis }).window;
    }
    resetConsentSessionForTests();
  }
});
