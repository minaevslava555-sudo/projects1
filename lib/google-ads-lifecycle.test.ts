import assert from "node:assert/strict";
import { test } from "node:test";
import { parseStoredConsent, serializeConsent } from "./consent";
import {
  GOOGLE_ADS_CONVERSION_LABEL,
  GOOGLE_ADS_ID,
  GOOGLE_ADS_SEND_TO,
} from "./google-ads-ids";
import {
  flushPendingGoogleAdsConversions,
  googleAdsDisableProperty,
  reportGoogleAdsLeadConversion,
  resetGoogleAdsClientStateForTests,
  setGoogleAdsTagReady,
} from "./google-ads";
import {
  resetGoogleAdsTagLifecycleForTests,
  startGoogleAdsTagLifecycle,
  type GoogleAdsTagHost,
  type GoogleAdsTagScript,
} from "./google-ads-lifecycle";

function validConfig() {
  return {
    enabled: true,
    adsId: GOOGLE_ADS_ID,
    conversionLabel: GOOGLE_ADS_CONVERSION_LABEL,
    sendTo: GOOGLE_ADS_SEND_TO,
  };
}

function createHarness(initialConsent: string | null) {
  resetGoogleAdsTagLifecycleForTests();
  let now = Date.parse("2026-12-26T00:00:00.000Z");
  let consentRaw = initialConsent;
  const gtagCalls: unknown[][] = [];
  const disableAtConsent: boolean[] = [];
  let script: GoogleAdsTagScript | null = null;
  const target: Record<string, unknown> = {};
  let reloads = 0;

  const host: GoogleAdsTagHost = {
    now: () => now,
    setTimeout: () => 0,
    clearTimeout: () => {},
    hostname: () => "havenly.pt",
    cookieHeader: () => "",
    expireCookie: () => {},
    getConsent: () => parseStoredConsent(consentRaw),
    getStorage: () => null,
    getConfig: () => validConfig(),
    getGtag: () => {
      return (...args: unknown[]) => {
        gtagCalls.push(args);
        if (args[0] === "consent" && args[1] === "update") {
          disableAtConsent.push(target[googleAdsDisableProperty()] === true);
        }
      };
    },
    ensureGtagStub: () => {},
    disableCollection: (disabled) => {
      target[googleAdsDisableProperty()] = disabled;
    },
    getScript: () => script,
    createScript: () => {
      const created: GoogleAdsTagScript = {
        id: "",
        async: true,
        src: "",
        dataset: {},
        onload: null,
        onerror: null,
        remove() {
          script = null;
        },
      };
      return created;
    },
    appendScript: (next) => {
      script = next;
    },
    reloadDocument: () => {
      reloads += 1;
    },
  };

  let session = startGoogleAdsTagLifecycle({
    server: { vercelProduction: true, demoBlocked: false },
    host,
  });

  return {
    get session() {
      return session;
    },
    remount() {
      session.dispose();
      session = startGoogleAdsTagLifecycle({
        server: { vercelProduction: true, demoBlocked: false },
        host,
      });
    },
    host,
    gtagCalls,
    disableAtConsent,
    target,
    now: () => now,
    setNow: (value: number) => {
      now = value;
    },
    setConsent: (value: string | null) => {
      consentRaw = value;
    },
    configCount: () =>
      gtagCalls.filter((call) => call[0] === "config").length,
    loadScript: () => {
      script?.onload?.();
    },
    currentScript: () => script,
    reloads: () => reloads,
  };
}

test("first tag load issues exactly one config", () => {
  resetGoogleAdsClientStateForTests();
  const granted = serializeConsent(
    "granted",
    new Date("2026-12-26T00:00:00.000Z"),
  );
  const harness = createHarness(granted);
  harness.session.sync();
  harness.loadScript();
  assert.equal(harness.configCount(), 1);
  harness.session.dispose();
});

test("focus storage and visibility do not reconfigure an unchanged tag", () => {
  resetGoogleAdsClientStateForTests();
  const granted = serializeConsent(
    "granted",
    new Date("2026-12-26T00:00:00.000Z"),
  );
  const harness = createHarness(granted);
  harness.session.sync();
  harness.loadScript();
  harness.session.sync();
  harness.session.onStorage("unrelated-key");
  harness.session.onStorage("havenly.consent.v1");
  harness.session.sync();
  assert.equal(harness.configCount(), 1);
  assert.equal(harness.reloads(), 0);
  harness.session.dispose();
});

test("repeated and concurrent ready calls keep a single config", () => {
  resetGoogleAdsClientStateForTests();
  const granted = serializeConsent(
    "granted",
    new Date("2026-12-26T00:00:00.000Z"),
  );
  const harness = createHarness(granted);
  harness.session.sync();
  harness.session.sync();
  harness.loadScript();
  harness.loadScript();
  harness.session.sync();
  assert.equal(harness.configCount(), 1);
  harness.session.dispose();
});

test("late onload after revoke does not configure the tag", () => {
  resetGoogleAdsClientStateForTests();
  const granted = serializeConsent(
    "granted",
    new Date("2026-12-26T00:00:00.000Z"),
  );
  const harness = createHarness(granted);
  harness.session.sync();
  const pending = harness.currentScript();
  harness.setConsent(serializeConsent("denied", new Date(harness.now())));
  harness.session.sync();
  pending?.onload?.();
  assert.equal(harness.configCount(), 0);
  assert.equal(harness.target[googleAdsDisableProperty()], true);
  harness.session.dispose();
});

test("revoke disables collection before consent update", () => {
  resetGoogleAdsClientStateForTests();
  const granted = serializeConsent(
    "granted",
    new Date("2026-12-26T00:00:00.000Z"),
  );
  const harness = createHarness(granted);
  harness.session.sync();
  harness.loadScript();
  harness.disableAtConsent.length = 0;
  harness.setConsent(serializeConsent("denied", new Date(harness.now())));
  harness.session.sync();
  assert.equal(harness.target[googleAdsDisableProperty()], true);
  assert.ok(harness.disableAtConsent.length > 0);
  assert.equal(
    harness.disableAtConsent.every((disabled) => disabled),
    true,
  );
  harness.session.dispose();
});

test("default denied document does not reload or load the tag", () => {
  resetGoogleAdsClientStateForTests();
  const harness = createHarness(null);
  harness.session.sync();
  assert.equal(harness.currentScript(), null);
  assert.equal(harness.configCount(), 0);
  assert.equal(harness.reloads(), 0);
  assert.equal(harness.target[googleAdsDisableProperty()], true);
  harness.session.dispose();
});

test("revoke before tag load started does not reload", () => {
  resetGoogleAdsClientStateForTests();
  const harness = createHarness(serializeConsent("denied"));
  harness.session.sync();
  assert.equal(harness.reloads(), 0);
  harness.session.dispose();
});

test("revoke after tag load started reloads the document", () => {
  resetGoogleAdsClientStateForTests();
  const harness = createHarness(serializeConsent("granted"));
  harness.session.sync();
  assert.ok(harness.currentScript());
  harness.setConsent(serializeConsent("denied"));
  harness.session.sync();
  assert.equal(harness.target[googleAdsDisableProperty()], true);
  assert.equal(harness.reloads(), 1);
  harness.session.dispose();
});

test("revoke after tag load finished reloads the document", () => {
  resetGoogleAdsClientStateForTests();
  const harness = createHarness(serializeConsent("granted"));
  harness.session.sync();
  harness.loadScript();
  harness.setConsent(null);
  harness.session.sync();
  assert.equal(harness.configCount(), 1);
  assert.equal(harness.reloads(), 1);
  assert.equal(harness.target[googleAdsDisableProperty()], true);
  harness.session.dispose();
});

test("revoke immediately drops a pending conversion", () => {
  resetGoogleAdsClientStateForTests();
  const granted = parseStoredConsent(serializeConsent("granted"));
  const harness = createHarness(serializeConsent("granted"));
  harness.session.sync();
  const pending = reportGoogleAdsLeadConversion({
    orderRef: "HV-REVOKE1",
    orderId: "id",
    runtime: {
      vercelProduction: true,
      demoBlocked: false,
      hostname: "havenly.pt",
      config: validConfig(),
      consent: granted,
    },
    storage: null,
    gtag: null,
  });
  assert.equal(pending.status, "pending");
  harness.setConsent(serializeConsent("denied"));
  harness.session.sync();
  setGoogleAdsTagReady(true);
  let calls = 0;
  flushPendingGoogleAdsConversions({
    runtime: {
      vercelProduction: true,
      demoBlocked: false,
      hostname: "havenly.pt",
      config: validConfig(),
      consent: granted,
    },
    storage: null,
    gtag: () => {
      calls += 1;
    },
  });
  assert.equal(calls, 0);
  harness.session.dispose();
});

test("document consent does not expire by a six-month timer", () => {
  resetGoogleAdsClientStateForTests();
  const harness = createHarness(serializeConsent("granted"));
  harness.session.sync();
  harness.loadScript();
  harness.setNow(harness.now() + 1000 * 60 * 60 * 24 * 30 * 6 + 1);
  harness.session.sync();
  assert.equal(harness.configCount(), 1);
  assert.equal(harness.reloads(), 0);
  harness.session.dispose();
});

test("unmount after grant does not configure a late load", () => {
  resetGoogleAdsClientStateForTests();
  const harness = createHarness(serializeConsent("granted"));
  harness.session.sync();
  harness.session.dispose();
  harness.loadScript();
  assert.equal(harness.configCount(), 0);
});

test("dispose and remount do not issue a second Google Ads config", () => {
  resetGoogleAdsClientStateForTests();
  const harness = createHarness(serializeConsent("granted"));
  harness.session.sync();
  harness.loadScript();
  assert.equal(harness.configCount(), 1);
  harness.remount();
  harness.session.sync();
  harness.loadScript();
  assert.equal(harness.configCount(), 1);
  harness.session.dispose();
});

test("revoke reloads the document only once across repeated sync", () => {
  resetGoogleAdsClientStateForTests();
  const harness = createHarness(serializeConsent("granted"));
  harness.session.sync();
  harness.loadScript();
  harness.setConsent(serializeConsent("denied"));
  harness.session.sync();
  harness.session.sync();
  harness.session.sync();
  assert.equal(harness.target[googleAdsDisableProperty()], true);
  assert.equal(harness.reloads(), 1);
  harness.session.dispose();
});
