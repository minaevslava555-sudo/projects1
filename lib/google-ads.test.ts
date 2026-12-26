import assert from "node:assert/strict";
import { test } from "node:test";
import { serializeConsent, parseStoredConsent } from "./consent";
import {
  GOOGLE_ADS_CONVERSION_LABEL,
  GOOGLE_ADS_ID,
  GOOGLE_ADS_SEND_TO,
} from "./google-ads-ids";
import {
  buildConversionPayload,
  canUseGoogleAdsRuntime,
  isGoogleAdsConfigValid,
  payloadContainsNoPii,
  readGoogleAdsClientConfig,
  reportGoogleAdsLeadConversion,
  resetGoogleAdsClientStateForTests,
  setGoogleAdsTagReady,
} from "./google-ads";
import { readGoogleAdsServerRuntime } from "./google-ads-server";

const granted = parseStoredConsent(serializeConsent("granted"));
const denied = parseStoredConsent(serializeConsent("denied"));

function validConfig() {
  return {
    enabled: true,
    adsId: GOOGLE_ADS_ID,
    conversionLabel: GOOGLE_ADS_CONVERSION_LABEL,
    sendTo: GOOGLE_ADS_SEND_TO,
  };
}

function runtime(partial: Partial<Parameters<typeof canUseGoogleAdsRuntime>[0]> = {}) {
  return {
    vercelProduction: true,
    demoBlocked: false,
    hostname: "havenly.pt",
    config: validConfig(),
    consent: granted,
    ...partial,
  };
}

test("send_to matches the official Google Ads fragment exactly", () => {
  assert.equal(GOOGLE_ADS_ID, "AW-18654480798");
  assert.equal(GOOGLE_ADS_CONVERSION_LABEL, "Hl7SCOaT3tQdEJ6Tk79F");
  assert.equal(GOOGLE_ADS_SEND_TO, "AW-18654480798/Hl7SCOaT3tQdEJ6Tk79F");
  assert.equal(GOOGLE_ADS_CONVERSION_LABEL.charCodeAt(5), "O".charCodeAt(0));
  assert.notEqual(GOOGLE_ADS_CONVERSION_LABEL.charCodeAt(5), "0".charCodeAt(0));
  assert.equal(buildConversionPayload("HV-TEST1").send_to, GOOGLE_ADS_SEND_TO);
});

test("config fail-closed unless flag and exact ids match", () => {
  assert.equal(isGoogleAdsConfigValid(validConfig()), true);
  assert.equal(
    isGoogleAdsConfigValid({ ...validConfig(), enabled: false }),
    false,
  );
  assert.equal(
    isGoogleAdsConfigValid({
      ...validConfig(),
      conversionLabel: "Hl7SC0aT3tQdEJ6Tk79F",
    }),
    false,
  );
  const fromEnv = readGoogleAdsClientConfig({
    NEXT_PUBLIC_GOOGLE_ADS_ENABLED: "true",
    NEXT_PUBLIC_GOOGLE_ADS_ID: GOOGLE_ADS_ID,
    NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL: GOOGLE_ADS_CONVERSION_LABEL,
  });
  assert.equal(isGoogleAdsConfigValid(fromEnv), true);
});

test("runtime requires Production, host, consent, and no DEMO", () => {
  assert.equal(canUseGoogleAdsRuntime(runtime()), true);
  assert.equal(canUseGoogleAdsRuntime(runtime({ vercelProduction: false })), false);
  assert.equal(canUseGoogleAdsRuntime(runtime({ hostname: "localhost" })), false);
  assert.equal(
    canUseGoogleAdsRuntime(runtime({ hostname: "projects1-six.vercel.app" })),
    false,
  );
  assert.equal(canUseGoogleAdsRuntime(runtime({ demoBlocked: true })), false);
  assert.equal(canUseGoogleAdsRuntime(runtime({ consent: denied })), false);
  assert.equal(canUseGoogleAdsRuntime(runtime({ consent: null })), false);
  assert.equal(
    canUseGoogleAdsRuntime(runtime({ hostname: "www.havenly.pt" })),
    true,
  );
});

test("server runtime is Production only on Vercel production", () => {
  assert.deepEqual(
    readGoogleAdsServerRuntime({
      VERCEL: "1",
      VERCEL_ENV: "production",
      NODE_ENV: "production",
    }),
    { vercelProduction: true, demoBlocked: false },
  );
  assert.equal(
    readGoogleAdsServerRuntime({ VERCEL: "1", VERCEL_ENV: "preview" })
      .vercelProduction,
    false,
  );
  assert.equal(readGoogleAdsServerRuntime({}).vercelProduction, false);
  assert.equal(
    readGoogleAdsServerRuntime({
      VERCEL: "1",
      VERCEL_ENV: "production",
    }).vercelProduction,
    false,
  );
  assert.equal(
    readGoogleAdsServerRuntime({
      VERCEL: "1",
      VERCEL_ENV: "production",
      NODE_ENV: "test",
    }).vercelProduction,
    false,
  );
  assert.equal(
    readGoogleAdsServerRuntime({
      VERCEL: "1",
      VERCEL_ENV: "production",
      NODE_ENV: "development",
    }).vercelProduction,
    false,
  );
  assert.equal(
    readGoogleAdsServerRuntime({
      VERCEL: "1",
      VERCEL_ENV: "production",
      NODE_ENV: "production",
      VERCEL_TARGET_ENV: "preview",
    }).vercelProduction,
    false,
  );
  assert.equal(
    readGoogleAdsServerRuntime({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "0",
    }).demoBlocked,
    true,
  );
});

test("successful conversion queues once and payload has no PII", () => {
  resetGoogleAdsClientStateForTests();
  setGoogleAdsTagReady(true);
  const events: unknown[][] = [];
  const gtag = (...args: unknown[]) => {
    events.push(args);
  };
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };

  const first = reportGoogleAdsLeadConversion({
    orderRef: "HV-BEFLGU",
    orderId: "order-1",
    runtime: runtime(),
    storage,
    gtag,
  });
  assert.equal(first.status, "queued");
  assert.equal(events.length, 1);
  const payload = events[0]?.[2] as Record<string, unknown>;
  assert.equal(payload.send_to, GOOGLE_ADS_SEND_TO);
  assert.equal(payload.transaction_id, "HV-BEFLGU");
  assert.equal(payload.value, 1);
  assert.equal(payload.currency, "EUR");
  assert.equal(payloadContainsNoPii(payload), true);

  const replay = reportGoogleAdsLeadConversion({
    orderRef: "HV-BEFLGU",
    orderId: "order-1",
    runtime: runtime(),
    storage,
    gtag,
  });
  assert.equal(replay.status, "skipped");
  assert.equal(events.length, 1);
});

test("does not mark queued when tag is not ready or gtag throws", () => {
  resetGoogleAdsClientStateForTests();
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  const pending = reportGoogleAdsLeadConversion({
    orderRef: "HV-E5PL3D",
    orderId: "order-2",
    runtime: runtime(),
    storage,
    gtag: null,
  });
  assert.equal(pending.status, "pending");
  assert.equal(store.size, 0);

  setGoogleAdsTagReady(true);
  const failed = reportGoogleAdsLeadConversion({
    orderRef: "HV-6EAHN4",
    orderId: "order-3",
    runtime: runtime(),
    storage,
    gtag: () => {
      throw new Error("blocked");
    },
  });
  assert.equal(failed.status, "skipped");
  assert.equal(store.has("havenly.ads.conversion.v1.HV-6EAHN4"), false);
});

test("API-unrelated refs and denied runtime produce zero conversions", () => {
  resetGoogleAdsClientStateForTests();
  setGoogleAdsTagReady(true);
  let calls = 0;
  const gtag = () => {
    calls += 1;
  };
  assert.equal(
    reportGoogleAdsLeadConversion({
      orderRef: "DEMO-ABC",
      orderId: "x",
      runtime: runtime(),
      storage: null,
      gtag,
    }).status,
    "skipped",
  );
  assert.equal(
    reportGoogleAdsLeadConversion({
      orderRef: "HV-BEFLGU",
      orderId: "x",
      runtime: runtime({ hostname: "localhost" }),
      storage: null,
      gtag,
    }).status,
    "skipped",
  );
  assert.equal(calls, 0);
});

test("concurrent calls for the same orderRef queue at most once", () => {
  resetGoogleAdsClientStateForTests();
  setGoogleAdsTagReady(true);
  let calls = 0;
  const gtag = () => {
    calls += 1;
    reportGoogleAdsLeadConversion({
      orderRef: "HV-CONCUR1",
      orderId: "id",
      runtime: runtime(),
      storage: null,
      gtag,
    });
  };
  const first = reportGoogleAdsLeadConversion({
    orderRef: "HV-CONCUR1",
    orderId: "id",
    runtime: runtime(),
    storage: null,
    gtag,
  });
  const second = reportGoogleAdsLeadConversion({
    orderRef: "HV-CONCUR1",
    orderId: "id",
    runtime: runtime(),
    storage: null,
    gtag,
  });
  assert.equal(first.status, "queued");
  assert.equal(second.status, "skipped");
  assert.equal(calls, 1);
});

test("unavailable localStorage still queues once in memory", () => {
  resetGoogleAdsClientStateForTests();
  setGoogleAdsTagReady(true);
  let calls = 0;
  const gtag = () => {
    calls += 1;
  };
  const throwingStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  assert.equal(
    reportGoogleAdsLeadConversion({
      orderRef: "HV-AAAAAA",
      orderId: "id",
      runtime: runtime(),
      storage: throwingStorage,
      gtag,
    }).status,
    "queued",
  );
  assert.equal(
    reportGoogleAdsLeadConversion({
      orderRef: "HV-AAAAAA",
      orderId: "id",
      runtime: runtime(),
      storage: throwingStorage,
      gtag,
    }).status,
    "skipped",
  );
  assert.equal(calls, 1);
});

test("pending conversion is queued only after the mock tag is ready", async () => {
  const ads = await import("./google-ads");
  ads.resetGoogleAdsClientStateForTests();
  let calls = 0;
  const gtag = () => {
    calls += 1;
  };
  const pending = ads.reportGoogleAdsLeadConversion({
    orderRef: "HV-PEND01",
    orderId: "id",
    runtime: runtime(),
    storage: null,
    gtag: null,
  });
  assert.equal(pending.status, "pending");
  assert.equal(calls, 0);

  ads.setGoogleAdsTagReady(true);
  ads.flushPendingGoogleAdsConversions({
    runtime: runtime(),
    storage: null,
    gtag,
  });
  assert.equal(calls, 1);

  ads.flushPendingGoogleAdsConversions({
    runtime: runtime(),
    storage: null,
    gtag,
  });
  assert.equal(calls, 1);
});

test("revoking consent drops a pending conversion", async () => {
  const ads = await import("./google-ads");
  ads.resetGoogleAdsClientStateForTests();
  ads.reportGoogleAdsLeadConversion({
    orderRef: "HV-REVOKE",
    orderId: "id",
    runtime: runtime(),
    storage: null,
    gtag: null,
  });
  ads.dropPendingGoogleAdsConversions();
  ads.setGoogleAdsTagReady(true);
  let calls = 0;
  ads.flushPendingGoogleAdsConversions({
    runtime: runtime({ consent: denied }),
    storage: null,
    gtag: () => {
      calls += 1;
    },
  });
  assert.equal(calls, 0);
});

test("client config reads NEXT_PUBLIC keys without requiring a whole env object", () => {
  const previous = {
    enabled: process.env.NEXT_PUBLIC_GOOGLE_ADS_ENABLED,
    id: process.env.NEXT_PUBLIC_GOOGLE_ADS_ID,
    label: process.env.NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL,
  };
  process.env.NEXT_PUBLIC_GOOGLE_ADS_ENABLED = "true";
  process.env.NEXT_PUBLIC_GOOGLE_ADS_ID = GOOGLE_ADS_ID;
  process.env.NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL = GOOGLE_ADS_CONVERSION_LABEL;
  try {
    assert.equal(isGoogleAdsConfigValid(readGoogleAdsClientConfig()), true);
  } finally {
    process.env.NEXT_PUBLIC_GOOGLE_ADS_ENABLED = previous.enabled;
    process.env.NEXT_PUBLIC_GOOGLE_ADS_ID = previous.id;
    process.env.NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL = previous.label;
  }
});

test("ga-disable flag turns collection off", async () => {
  const ads = await import("./google-ads");
  const target: Record<string, unknown> = {};
  ads.setGoogleAdsCollectionDisabled(true, target);
  assert.equal(target[ads.googleAdsDisableProperty()], true);
  ads.setGoogleAdsCollectionDisabled(false, target);
  assert.equal(target[ads.googleAdsDisableProperty()], false);
});

test("contradictory Google Ads config stays fail-closed", () => {
  assert.equal(
    isGoogleAdsConfigValid({
      enabled: true,
      adsId: "",
      conversionLabel: GOOGLE_ADS_CONVERSION_LABEL,
      sendTo: "",
    }),
    false,
  );
  assert.equal(
    isGoogleAdsConfigValid({
      enabled: true,
      adsId: GOOGLE_ADS_ID,
      conversionLabel: GOOGLE_ADS_CONVERSION_LABEL,
      sendTo: "AW-18654480798/Hl7SC0aT3tQdEJ6Tk79F",
    }),
    false,
  );
});
