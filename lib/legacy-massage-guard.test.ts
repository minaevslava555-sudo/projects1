/**
 * B+C guard: new massage orders require Massage v1; legacy minutes path is closed.
 * Idempotent replay of previously saved orders must bypass live admission gates.
 * Inadmissible new writes must not create a Redis claim.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolveBookingPricing } from "@/lib/booking-pricing";
import {
  MASSAGE_V1_QUOTE_REVISION,
  MASSAGE_V1_TARIFFS,
  WELLNESS_EQUIPMENT,
} from "@/lib/massage-wellness-catalog";
import { calculateMassageV1Price } from "@/lib/massage-wellness-pricing";
import { resolveOrderPricing } from "@/lib/order-pricing";
import { buildOrderRequestFingerprint } from "@/lib/order-request-fingerprint";
import {
  handleOrderPost,
  type OrderRouteDeps,
} from "@/lib/order-route-handler";
import {
  isPostgresJsonValueRepresentable,
  isPostgresTextRepresentable,
  isValidCivilServiceDate,
} from "@/lib/orders";

const root = process.cwd();

function baseOrderFields(extra: Record<string, unknown> = {}) {
  return {
    turnstileToken: "test-turnstile-token",
    idempotencyKey: "idem-legacy-guard",
    draftToken: "draft-token",
    name: "Test User",
    phone: "+351900000000",
    service: "massage",
    date: "2026-12-01",
    preferredTime: "10:00",
    streetAddress: "Rua Test 1",
    city: "Lisboa",
    ...extra,
  };
}

type ClaimCounter = { calls: number };

function baseDeps(
  claimCounter: ClaimCounter,
  overrides: Partial<OrderRouteDeps> = {},
): OrderRouteDeps {
  return {
    cleanupOrphanRepairPhotos: async () => ({ drafts: 0, files: 0 }),
    clientIpFromHeaders: () => "127.0.0.1",
    consumeRateLimit: async () => ({ ok: true as const, remaining: 9 }),
    verifyTurnstileToken: async () => ({ ok: true }),
    normalizeIdempotencyKey: (value: unknown) =>
      typeof value === "string" && value.trim() ? value.trim() : null,
    getIdempotentOrder: async () => null,
    claimIdempotencyKeyWithToken: async () => {
      claimCounter.calls += 1;
      return {
        status: "claimed" as const,
        claimPayload: '{"id":"__pending__"}',
      };
    },
    releasePendingIdempotencyKey: async () => true,
    finalizePendingIdempotencyKey: async () => "finalized" as const,
    storeIdempotentOrder: async () => undefined,
    verifyDraftToken: () => ({
      ok: true as const,
      draftId: "draft-1",
      exp: 1_900_000_000,
    }),
    isDraftConsumed: async () => false,
    assertPhotosBelongToDraft: async () => ({ ok: true as const }),
    markDraftConsumed: async () => undefined,
    resolveOrderPricing,
    generateOrderRef: () => "HV-LG",
    saveOrderToSupabase: async () => {
      throw new Error("must not save");
    },
    findOrderByIdempotencyKey: async () => null,
    notifyAdminAboutOrder: async () => undefined,
    ...overrides,
  };
}

async function postOrder(body: Record<string, unknown>, deps: OrderRouteDeps) {
  return handleOrderPost(
    new Request("http://localhost/api/order", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    deps,
  );
}

function legacyFingerprint(minutes: number, category: string | null = null) {
  return buildOrderRequestFingerprint({
    name: "Test User",
    phone: "+351900000000",
    service: "massage",
    date: "2026-12-01",
    preferredTime: "10:00",
    streetAddress: "Rua Test 1",
    city: "Lisboa",
    apartmentFloor: null,
    accessInstructions: null,
    details: null,
    problemDescription: null,
    massageCategory: category,
    rooms: null,
    massageMinutes: minutes,
    repairPhotoPaths: [],
  });
}

function v1Fingerprint(tariffId: string) {
  return buildOrderRequestFingerprint({
    name: "Test User",
    phone: "+351900000000",
    service: "massage",
    date: "2026-12-01",
    preferredTime: "10:00",
    streetAddress: "Rua Test 1",
    city: "Lisboa",
    apartmentFloor: null,
    accessInstructions: null,
    details: null,
    problemDescription: null,
    massageCategory: null,
    rooms: null,
    massageMinutes: null,
    repairPhotoPaths: [],
    massageVersion: "v1",
    massageTariffId: tariffId,
  });
}

async function expectRejectZeroClaim(
  body: Record<string, unknown>,
  errorPattern: RegExp,
  overrides: Partial<OrderRouteDeps> = {},
  expectedStatus = 400,
) {
  const claims: ClaimCounter = { calls: 0 };
  let pricingCalls = 0;
  let saveCalls = 0;
  let notifyCalls = 0;
  let releaseCalls = 0;
  const response = await postOrder(
    body,
    baseDeps(claims, {
      resolveOrderPricing: async () => {
        pricingCalls += 1;
        throw new Error("pricing must not run");
      },
      saveOrderToSupabase: async () => {
        saveCalls += 1;
        throw new Error("save must not run");
      },
      notifyAdminAboutOrder: async () => {
        notifyCalls += 1;
      },
      releasePendingIdempotencyKey: async () => {
        releaseCalls += 1;
        throw new Error("release must not run for pre-claim reject");
      },
      ...overrides,
    }),
  );
  assert.equal(response.status, expectedStatus);
  const json = (await response.json()) as { ok: boolean; error?: string };
  assert.equal(json.ok, false);
  assert.match(String(json.error), errorPattern);
  assert.equal(claims.calls, 0, "inadmissible payload must not claim Redis");
  assert.equal(releaseCalls, 0, "pre-claim reject must not depend on release");
  assert.equal(pricingCalls, 0);
  assert.equal(saveCalls, 0);
  assert.equal(notifyCalls, 0);
}

function v1Body(
  idempotencyKey: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return baseOrderFields({
    idempotencyKey,
    massageVersion: "v1",
    massageTariffId: "relaxing-60",
    massageQuoteRevision: MASSAGE_V1_QUOTE_REVISION,
    ...extra,
  });
}

function v1FingerprintWithEquipment(
  tariffId: string,
  wellnessEquipmentIds: string[],
) {
  return buildOrderRequestFingerprint({
    name: "Test User",
    phone: "+351900000000",
    service: "massage",
    date: "2026-12-01",
    preferredTime: "10:00",
    streetAddress: "Rua Test 1",
    city: "Lisboa",
    apartmentFloor: null,
    accessInstructions: null,
    details: null,
    problemDescription: null,
    massageCategory: null,
    rooms: null,
    massageMinutes: null,
    repairPhotoPaths: [],
    massageVersion: "v1",
    massageTariffId: tariffId,
    wellnessEquipmentIds,
  });
}

async function withMassageOrdersEnabled<T>(
  run: () => Promise<T>,
  extraEnv: Record<string, string | undefined> = {},
): Promise<T> {
  const keys = [
    "MASSAGE_V1_ORDERS_ENABLED",
    "MASSAGE_V1_EQUIPMENT_BOOKABLE",
    "MASSAGE_V1_PREMIUM_WELLNESS_BOOKABLE",
    ...Object.keys(extraEnv),
  ];
  const previous = new Map<string, string | undefined>();
  for (const key of keys) {
    previous.set(key, process.env[key]);
  }
  process.env.MASSAGE_V1_ORDERS_ENABLED = "true";
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const key of keys) {
      const prev = previous.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
}

test("unknown key + legacy minutes rejected with zero claim", async () => {
  for (const minutes of [60, 90, 120] as const) {
    await expectRejectZeroClaim(
      baseOrderFields({
        idempotencyKey: `idem-legacy-${minutes}`,
        massageMinutes: minutes,
      }),
      /massageVersion:\s*v1|устаревш/i,
    );
  }
});

test("unknown key + legacy massageVersion v0 rejected with zero claim", async () => {
  await expectRejectZeroClaim(
    baseOrderFields({
      idempotencyKey: "idem-legacy-v0",
      massageVersion: "v0",
      massageMinutes: 60,
    }),
    /massageVersion:\s*v1|устаревш/i,
  );
});

test("unknown key + missing version rejected with zero claim", async () => {
  await expectRejectZeroClaim(
    baseOrderFields({
      idempotencyKey: "idem-missing-ver",
      massageMinutes: 60,
    }),
    /massageVersion:\s*v1|устаревш/i,
  );
});

test("unknown key + orders flag off rejected with zero claim", async () => {
  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  delete process.env.MASSAGE_V1_ORDERS_ENABLED;
  try {
    await expectRejectZeroClaim(
      baseOrderFields({
        idempotencyKey: "idem-v1-flag-off",
        massageVersion: "v1",
        massageTariffId: "relaxing-60",
        massageQuoteRevision: MASSAGE_V1_QUOTE_REVISION,
      }),
      /Massage v1/i,
    );
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("unknown key + stale revision rejected with zero claim", async () => {
  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  process.env.MASSAGE_V1_ORDERS_ENABLED = "true";
  try {
    await expectRejectZeroClaim(
      baseOrderFields({
        idempotencyKey: "idem-stale-rev",
        massageVersion: "v1",
        massageTariffId: "relaxing-60",
        massageQuoteRevision: "massage-v1-stale",
      }),
      /Тарифы обновились|quote/i,
    );
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("mixed legacy minutes with massageVersion v1 is rejected with zero claim", async () => {
  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  process.env.MASSAGE_V1_ORDERS_ENABLED = "true";
  try {
    await expectRejectZeroClaim(
      baseOrderFields({
        idempotencyKey: "idem-mixed",
        massageVersion: "v1",
        massageTariffId: "relaxing-60",
        massageQuoteRevision: MASSAGE_V1_QUOTE_REVISION,
        massageMinutes: 60,
      }),
      /massageMinutes/,
    );
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("client priceEuro tampering is rejected with zero claim", async () => {
  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  process.env.MASSAGE_V1_ORDERS_ENABLED = "true";
  try {
    await expectRejectZeroClaim(
      baseOrderFields({
        idempotencyKey: "idem-price-tamper",
        massageVersion: "v1",
        massageTariffId: "relaxing-60",
        massageQuoteRevision: MASSAGE_V1_QUOTE_REVISION,
        priceEuro: 1,
      }),
      /Unexpected field:\s*priceEuro/i,
    );
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("invalid Massage v1 tariff is rejected with zero claim", async () => {
  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  process.env.MASSAGE_V1_ORDERS_ENABLED = "true";
  try {
    await expectRejectZeroClaim(
      baseOrderFields({
        idempotencyKey: "idem-bad-tariff",
        massageVersion: "v1",
        massageTariffId: "not-a-tariff",
        massageQuoteRevision: MASSAGE_V1_QUOTE_REVISION,
      }),
      /./,
    );
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("existing legacy v0 + matching fingerprint returns original without claim/save/notify", async () => {
  const idempotencyKey = "idem-replay-legacy-v0";
  const fp = legacyFingerprint(60);
  const persisted = {
    id: "ord-legacy-v0",
    orderRef: "HV-LEG0",
    pricingMode: "fixed" as const,
    priceEuro: 45,
    requestFingerprint: fp,
  };
  const redisResult = {
    id: persisted.id,
    orderRef: persisted.orderRef,
    pricingMode: persisted.pricingMode,
    priceEuro: persisted.priceEuro,
    telegramOk: true,
  };
  const claims: ClaimCounter = { calls: 0 };
  let pricingCalls = 0;
  let saveCalls = 0;
  let notifyCalls = 0;

  const response = await postOrder(
    baseOrderFields({
      idempotencyKey,
      massageVersion: "v0",
      massageMinutes: 60,
    }),
    baseDeps(claims, {
      getIdempotentOrder: async () => redisResult,
      findOrderByIdempotencyKey: async () => persisted,
      resolveOrderPricing: async () => {
        pricingCalls += 1;
        throw new Error("must not price");
      },
      saveOrderToSupabase: async () => {
        saveCalls += 1;
        throw new Error("must not save");
      },
      notifyAdminAboutOrder: async () => {
        notifyCalls += 1;
      },
    }),
  );

  assert.equal(response.status, 200);
  const json = (await response.json()) as {
    ok: boolean;
    orderRef: string;
    priceEuro: number;
  };
  assert.equal(json.ok, true);
  assert.equal(json.orderRef, "HV-LEG0");
  assert.equal(json.priceEuro, 45);
  assert.equal(claims.calls, 0);
  assert.equal(pricingCalls, 0);
  assert.equal(saveCalls, 0);
  assert.equal(notifyCalls, 0);
});

test("existing legacy order identical replay returns original without save/price/notify", async () => {
  const idempotencyKey = "idem-replay-legacy";
  const fp = legacyFingerprint(60);
  const persisted = {
    id: "ord-legacy-1",
    orderRef: "HV-LEG1",
    pricingMode: "fixed" as const,
    priceEuro: 45,
    requestFingerprint: fp,
  };
  const redisResult = {
    id: persisted.id,
    orderRef: persisted.orderRef,
    pricingMode: persisted.pricingMode,
    priceEuro: persisted.priceEuro,
    telegramOk: true,
  };
  const claims: ClaimCounter = { calls: 0 };
  let pricingCalls = 0;
  let saveCalls = 0;
  let notifyCalls = 0;

  const response = await postOrder(
    baseOrderFields({
      idempotencyKey,
      massageMinutes: 60,
    }),
    baseDeps(claims, {
      getIdempotentOrder: async () => redisResult,
      findOrderByIdempotencyKey: async () => persisted,
      resolveOrderPricing: async () => {
        pricingCalls += 1;
        throw new Error("must not price");
      },
      saveOrderToSupabase: async () => {
        saveCalls += 1;
        throw new Error("must not save");
      },
      notifyAdminAboutOrder: async () => {
        notifyCalls += 1;
      },
    }),
  );

  assert.equal(response.status, 200);
  const json = (await response.json()) as { ok: boolean; orderRef: string };
  assert.equal(json.ok, true);
  assert.equal(json.orderRef, "HV-LEG1");
  assert.equal(claims.calls, 0);
  assert.equal(pricingCalls, 0);
  assert.equal(saveCalls, 0);
  assert.equal(notifyCalls, 0);
});

test("existing v1 order replays when orders flag is off", async () => {
  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  delete process.env.MASSAGE_V1_ORDERS_ENABLED;
  try {
    const idempotencyKey = "idem-replay-v1-flag-off";
    const fp = v1Fingerprint("relaxing-60");
    const persisted = {
      id: "ord-v1-1",
      orderRef: "HV-V1A",
      pricingMode: "fixed" as const,
      priceEuro: 70,
      requestFingerprint: fp,
    };
    const redisResult = {
      id: persisted.id,
      orderRef: persisted.orderRef,
      pricingMode: persisted.pricingMode,
      priceEuro: persisted.priceEuro,
      telegramOk: true,
    };
    const claims: ClaimCounter = { calls: 0 };
    let pricingCalls = 0;
    let notifyCalls = 0;

    const response = await postOrder(
      baseOrderFields({
        idempotencyKey,
        massageVersion: "v1",
        massageTariffId: "relaxing-60",
        massageQuoteRevision: MASSAGE_V1_QUOTE_REVISION,
      }),
      baseDeps(claims, {
        getIdempotentOrder: async () => redisResult,
        findOrderByIdempotencyKey: async () => persisted,
        resolveOrderPricing: async () => {
          pricingCalls += 1;
          throw new Error("must not price");
        },
        notifyAdminAboutOrder: async () => {
          notifyCalls += 1;
        },
      }),
    );

    assert.equal(response.status, 200);
    const json = (await response.json()) as { ok: boolean; orderRef: string };
    assert.equal(json.ok, true);
    assert.equal(json.orderRef, "HV-V1A");
    assert.equal(claims.calls, 0);
    assert.equal(pricingCalls, 0);
    assert.equal(notifyCalls, 0);
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("existing v1 order replays with outdated quote revision", async () => {
  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  process.env.MASSAGE_V1_ORDERS_ENABLED = "true";
  try {
    const idempotencyKey = "idem-replay-v1-stale-rev";
    const fp = v1Fingerprint("sports-60");
    const persisted = {
      id: "ord-v1-2",
      orderRef: "HV-V1B",
      pricingMode: "fixed" as const,
      priceEuro: 80,
      requestFingerprint: fp,
    };
    const redisResult = {
      id: persisted.id,
      orderRef: persisted.orderRef,
      pricingMode: persisted.pricingMode,
      priceEuro: persisted.priceEuro,
      telegramOk: false,
    };
    const claims: ClaimCounter = { calls: 0 };

    const response = await postOrder(
      baseOrderFields({
        idempotencyKey,
        massageVersion: "v1",
        massageTariffId: "sports-60",
        massageQuoteRevision: "massage-v1-outdated",
      }),
      baseDeps(claims, {
        getIdempotentOrder: async () => redisResult,
        findOrderByIdempotencyKey: async () => persisted,
      }),
    );

    assert.equal(response.status, 200);
    const json = (await response.json()) as {
      ok: boolean;
      orderRef: string;
      priceEuro: number;
    };
    assert.equal(json.ok, true);
    assert.equal(json.orderRef, "HV-V1B");
    assert.equal(json.priceEuro, 80);
    assert.equal(claims.calls, 0);
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("existing key + changed payload is rejected without claim", async () => {
  const idempotencyKey = "idem-fp-mismatch";
  const fp = legacyFingerprint(60);
  const persisted = {
    id: "ord-secret",
    orderRef: "HV-SEC",
    pricingMode: "fixed" as const,
    priceEuro: 45,
    requestFingerprint: fp,
  };
  const redisResult = {
    id: persisted.id,
    orderRef: persisted.orderRef,
    pricingMode: persisted.pricingMode,
    priceEuro: persisted.priceEuro,
    telegramOk: true,
  };
  const claims: ClaimCounter = { calls: 0 };

  const response = await postOrder(
    baseOrderFields({
      idempotencyKey,
      massageMinutes: 90,
    }),
    baseDeps(claims, {
      getIdempotentOrder: async () => redisResult,
      findOrderByIdempotencyKey: async () => persisted,
    }),
  );

  assert.equal(response.status, 409);
  const json = (await response.json()) as { ok: boolean; error?: string };
  assert.equal(json.ok, false);
  assert.match(String(json.error), /идемпотентности|idempotency/i);
  assert.equal(String(json.error).includes("HV-SEC"), false);
  assert.equal(claims.calls, 0);
});

test("durable DB recovery replays matching order without claim/notify/save", async () => {
  const idempotencyKey = "idem-durable-replay";
  const fp = v1Fingerprint("targeted-30");
  const persisted = {
    id: "ord-durable-1",
    orderRef: "HV-DUR",
    pricingMode: "fixed" as const,
    priceEuro: 55,
    requestFingerprint: fp,
  };
  const claims: ClaimCounter = { calls: 0 };
  let saveCalls = 0;
  let notifyCalls = 0;
  let pricingCalls = 0;

  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  delete process.env.MASSAGE_V1_ORDERS_ENABLED;
  try {
    const response = await postOrder(
      baseOrderFields({
        idempotencyKey,
        massageVersion: "v1",
        massageTariffId: "targeted-30",
        massageQuoteRevision: "stale-rev-ok-for-replay",
      }),
      baseDeps(claims, {
        getIdempotentOrder: async () => null,
        findOrderByIdempotencyKey: async () => persisted,
        resolveOrderPricing: async () => {
          pricingCalls += 1;
          throw new Error("must not price");
        },
        saveOrderToSupabase: async () => {
          saveCalls += 1;
          throw new Error("must not save");
        },
        notifyAdminAboutOrder: async () => {
          notifyCalls += 1;
        },
      }),
    );

    assert.equal(response.status, 200);
    const json = (await response.json()) as { ok: boolean; orderRef: string };
    assert.equal(json.ok, true);
    assert.equal(json.orderRef, "HV-DUR");
    assert.equal(claims.calls, 0);
    assert.equal(pricingCalls, 0);
    assert.equal(saveCalls, 0);
    assert.equal(notifyCalls, 0);
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("pending claim without persisted order stays processing without new claim", async () => {
  const claims: ClaimCounter = { calls: 0 };
  const response = await postOrder(
    baseOrderFields({
      idempotencyKey: "idem-pending-legacy",
      massageMinutes: 60,
    }),
    baseDeps(claims, {
      getIdempotentOrder: async () => ({
        id: "__pending__",
        orderRef: "",
        pricingMode: "fixed",
        priceEuro: null,
        telegramOk: false,
      }),
      findOrderByIdempotencyKey: async () => null,
    }),
  );
  assert.equal(response.status, 409);
  const json = (await response.json()) as { ok: boolean; error?: string };
  assert.match(String(json.error), /обрабатывается|processing/i);
  assert.equal(claims.calls, 0);
});

test("admission rejection never depends on Redis release (zero claim)", async () => {
  // If claim were taken before admission, a failed release could leave pending.
  // Assert architectural invariant: reject path does not call claim at all.
  const claims: ClaimCounter = { calls: 0 };
  let releaseCalls = 0;
  const response = await postOrder(
    baseOrderFields({
      idempotencyKey: "idem-no-release-needed",
      massageMinutes: 60,
    }),
    baseDeps(claims, {
      releasePendingIdempotencyKey: async () => {
        releaseCalls += 1;
        throw new Error("release must not be required for admission reject");
      },
    }),
  );
  assert.equal(response.status, 400);
  assert.equal(claims.calls, 0);
  assert.equal(releaseCalls, 0);
});

test("concurrent admissible race: claim=exists replays without duplicate save", async () => {
  const previous = process.env.MASSAGE_V1_ORDERS_ENABLED;
  process.env.MASSAGE_V1_ORDERS_ENABLED = "true";
  try {
    const idempotencyKey = "idem-concurrent-v1";
    const fp = v1Fingerprint("relaxing-60");
    const persisted = {
      id: "ord-race-1",
      orderRef: "HV-RACE",
      pricingMode: "fixed" as const,
      priceEuro: 70,
      requestFingerprint: fp,
    };
    const completed = {
      id: persisted.id,
      orderRef: persisted.orderRef,
      pricingMode: persisted.pricingMode,
      priceEuro: persisted.priceEuro,
      telegramOk: true,
    };
    const claims: ClaimCounter = { calls: 0 };
    let saveCalls = 0;
    let notifyCalls = 0;
    let claimed = false;

    const response = await postOrder(
      baseOrderFields({
        idempotencyKey,
        massageVersion: "v1",
        massageTariffId: "relaxing-60",
        massageQuoteRevision: MASSAGE_V1_QUOTE_REVISION,
      }),
      baseDeps(claims, {
        // Pre-claim durable miss; after lost claim race, Redis/DB show winner.
        getIdempotentOrder: async () => (claimed ? completed : null),
        findOrderByIdempotencyKey: async () => (claimed ? persisted : null),
        claimIdempotencyKeyWithToken: async () => {
          claims.calls += 1;
          claimed = true;
          return { status: "exists" as const };
        },
        saveOrderToSupabase: async () => {
          saveCalls += 1;
          throw new Error("must not save");
        },
        notifyAdminAboutOrder: async () => {
          notifyCalls += 1;
        },
      }),
    );

    assert.equal(response.status, 200);
    const json = (await response.json()) as { ok: boolean; orderRef: string };
    assert.equal(json.ok, true);
    assert.equal(json.orderRef, "HV-RACE");
    assert.equal(saveCalls, 0);
    assert.equal(notifyCalls, 0);
    assert.equal(claims.calls, 1);
  } finally {
    if (previous === undefined) delete process.env.MASSAGE_V1_ORDERS_ENABLED;
    else process.env.MASSAGE_V1_ORDERS_ENABLED = previous;
  }
});

test("all five approved Massage v1 tariffs price correctly", () => {
  const expected: Array<{ id: keyof typeof MASSAGE_V1_TARIFFS; euro: number }> =
    [
      { id: "relaxing-60", euro: 70 },
      { id: "sports-60", euro: 80 },
      { id: "targeted-30", euro: 55 },
      { id: "targeted-60", euro: 85 },
      { id: "premium-wellness-120", euro: 120 },
    ];
  for (const row of expected) {
    const priced = calculateMassageV1Price(
      { tariffId: row.id },
      { equipmentBookable: true, premiumWellnessBookable: true },
    );
    assert.equal("error" in priced, false);
    if ("error" in priced) return;
    assert.equal(priced.priceEuro, row.euro);
  }
});

test("resolveOrderPricing and resolveBookingPricing reject legacy massage", async () => {
  const order = await resolveOrderPricing(
    { service: "massage", massageMinutes: 90 },
    async () => {
      throw new Error("book must not load");
    },
  );
  assert.equal(order.ok, false);

  const booking = resolveBookingPricing({
    service: "massage",
    massageMinutes: 60,
  });
  assert.equal("error" in booking, true);
});

test("wizard no longer exposes MASSAGE_OPTIONS booking UI", () => {
  const src = readFileSync(
    path.join(root, "components", "booking-wizard.tsx"),
    "utf8",
  );
  assert.equal(/MASSAGE_OPTIONS/.test(src), false);
  assert.equal(/\?\?\s*45/.test(src), false);
  assert.match(src, /massageBookingUnavailable/);
  assert.match(src, /isMassageV1PreviewOnly && !IS_PUBLIC_DEMO/);
});

test("EN/PT unavailable copy present; DEMO note keys intact", () => {
  const en = JSON.parse(
    readFileSync(path.join(root, "messages", "en.json"), "utf8"),
  );
  const pt = JSON.parse(
    readFileSync(path.join(root, "messages", "pt-PT.json"), "utf8"),
  );
  assert.match(
    String(en.BookingWizard.massageBookingUnavailable),
    /temporarily unavailable/i,
  );
  assert.match(
    String(pt.BookingWizard.massageBookingUnavailable),
    /temporariamente indisponível/i,
  );
  assert.match(String(en.BookingWizard.demoSuccessBody), /No real booking/i);
  assert.match(
    String(pt.BookingWizard.demoSuccessBody),
    /Nenhuma reserva real/i,
  );
});

/**
 * Full Massage v1 business-admission matrix: every deterministic reject must
 * happen before Redis claim (zero claim / release / insert / notify).
 */
test("Massage v1 inadmissible matrix: zero claim/release/insert/notify", async () => {
  const cases: Array<{
    name: string;
    env?: Record<string, string | undefined>;
    body: Record<string, unknown>;
    error: RegExp;
  }> = [
    {
      name: "orders flag off",
      env: { MASSAGE_V1_ORDERS_ENABLED: undefined },
      body: v1Body("idem-mx-orders-off"),
      error: /Massage v1/i,
    },
    {
      name: "stale quote revision",
      body: v1Body("idem-mx-stale-rev", {
        massageQuoteRevision: "massage-v1-stale",
      }),
      error: /Тарифы обновились|quote/i,
    },
    {
      name: "missing quote revision",
      body: (() => {
        const b = v1Body("idem-mx-no-rev");
        delete b.massageQuoteRevision;
        return b;
      })(),
      error: /версию тарифов|quote/i,
    },
    {
      name: "unknown version",
      body: v1Body("idem-mx-bad-ver", { massageVersion: "v9" }),
      error: /верси|version|устаревш/i,
    },
    {
      name: "invalid tariff",
      body: v1Body("idem-mx-bad-tariff", {
        massageTariffId: "not-a-tariff",
      }),
      error: /tariff|тариф/i,
    },
    {
      name: "legacy minutes mixed",
      body: v1Body("idem-mx-minutes", { massageMinutes: 60 }),
      error: /massageMinutes/,
    },
    {
      name: "legacy category mixed",
      body: v1Body("idem-mx-category", { massageCategory: "relaxing" }),
      error: /massageCategory/,
    },
    {
      name: "client priceEuro tamper",
      body: v1Body("idem-mx-price", { priceEuro: 1 }),
      error: /Unexpected field:\s*priceEuro/i,
    },
    {
      name: "client totalSessionMinutes tamper",
      body: v1Body("idem-mx-minutes-tamper", { totalSessionMinutes: 1 }),
      error: /Unexpected field:\s*totalSessionMinutes/i,
    },
    {
      name: "Premium disabled",
      env: { MASSAGE_V1_PREMIUM_WELLNESS_BOOKABLE: undefined },
      body: v1Body("idem-mx-prem-off", {
        massageTariffId: "premium-wellness-120",
      }),
      error: /Premium Wellness/i,
    },
    {
      name: "Premium + foot-system",
      env: { MASSAGE_V1_PREMIUM_WELLNESS_BOOKABLE: "true" },
      body: v1Body("idem-mx-prem-foot", {
        massageTariffId: "premium-wellness-120",
        wellnessEquipmentIds: ["foot-system"],
      }),
      error: /Premium Wellness already includes/i,
    },
    {
      name: "Premium + all paid add-ons",
      env: { MASSAGE_V1_PREMIUM_WELLNESS_BOOKABLE: "true" },
      body: v1Body("idem-mx-prem-all", {
        massageTariffId: "premium-wellness-120",
        wellnessEquipmentIds: [
          "foot-system",
          "eye-system",
          "moxi",
          "top-relax",
        ],
      }),
      error: /Premium Wellness already includes/i,
    },
    {
      name: "equipment disabled",
      env: { MASSAGE_V1_EQUIPMENT_BOOKABLE: undefined },
      body: v1Body("idem-mx-equip-off", {
        wellnessEquipmentIds: ["foot-system"],
      }),
      error: /Wellness equipment/i,
    },
    {
      name: "unknown equipment",
      env: { MASSAGE_V1_EQUIPMENT_BOOKABLE: "true" },
      body: v1Body("idem-mx-unk-equip", {
        wellnessEquipmentIds: ["laser-gun"],
      }),
      error: /Unknown wellness equipment/i,
    },
    {
      name: "duplicate equipment",
      env: { MASSAGE_V1_EQUIPMENT_BOOKABLE: "true" },
      body: v1Body("idem-mx-dup-equip", {
        wellnessEquipmentIds: ["foot-system", "foot-system"],
      }),
      error: /Duplicate wellness equipment/i,
    },
    {
      name: "equipment not an array",
      env: { MASSAGE_V1_EQUIPMENT_BOOKABLE: "true" },
      body: v1Body("idem-mx-equip-shape", {
        wellnessEquipmentIds: "foot-system",
      }),
      error: /Invalid wellness equipment/i,
    },
  ];

  for (const row of cases) {
    await withMassageOrdersEnabled(async () => {
      await expectRejectZeroClaim(row.body, row.error);
    }, row.env ?? {});
  }
});

test("business reject does not create claim when release is unavailable", async () => {
  await withMassageOrdersEnabled(
    async () => {
      const claims: ClaimCounter = { calls: 0 };
      let releaseCalls = 0;
      const response = await postOrder(
        v1Body("idem-release-unavailable", {
          massageTariffId: "premium-wellness-120",
        }),
        baseDeps(claims, {
          releasePendingIdempotencyKey: async () => {
            releaseCalls += 1;
            throw new Error("Redis release unavailable");
          },
        }),
      );
      assert.equal(response.status, 400);
      assert.equal(claims.calls, 0);
      assert.equal(releaseCalls, 0);
    },
    { MASSAGE_V1_PREMIUM_WELLNESS_BOOKABLE: undefined },
  );
});

test("catalog unavailable tariff/equipment rejected by shared calculator", () => {
  const tariff = MASSAGE_V1_TARIFFS["targeted-30"];
  const equip = WELLNESS_EQUIPMENT["moxi"];
  const prevTariff = tariff.available;
  const prevEquip = equip.available;
  try {
    tariff.available = false;
    const t = calculateMassageV1Price({ tariffId: "targeted-30" });
    assert.ok("error" in t);
    if ("error" in t) {
      assert.match(t.error, /tariff unavailable/i);
    }

    tariff.available = true;
    equip.available = false;
    const e = calculateMassageV1Price(
      {
        tariffId: "relaxing-60",
        wellnessEquipmentIds: ["moxi"],
      },
      { equipmentBookable: true },
    );
    assert.ok("error" in e);
    if ("error" in e) {
      assert.match(e.error, /equipment unavailable/i);
    }
  } finally {
    tariff.available = prevTariff;
    equip.available = prevEquip;
  }
});

test("catalog unavailable tariff/equipment rejected pre-claim on route", async () => {
  await withMassageOrdersEnabled(
    async () => {
      const tariff = MASSAGE_V1_TARIFFS["sports-60"];
      const equip = WELLNESS_EQUIPMENT["eye-system"];
      const prevTariff = tariff.available;
      const prevEquip = equip.available;
      try {
        tariff.available = false;
        await expectRejectZeroClaim(
          v1Body("idem-mx-tariff-unavail", {
            massageTariffId: "sports-60",
          }),
          /tariff unavailable/i,
        );

        tariff.available = true;
        equip.available = false;
        await expectRejectZeroClaim(
          v1Body("idem-mx-equip-unavail", {
            wellnessEquipmentIds: ["eye-system"],
          }),
          /equipment unavailable/i,
        );
      } finally {
        tariff.available = prevTariff;
        equip.available = prevEquip;
      }
    },
    { MASSAGE_V1_EQUIPMENT_BOOKABLE: "true" },
  );
});

test("all five admissible tariffs POST with zero business reject after claim", async () => {
  const expected: Array<{
    id: keyof typeof MASSAGE_V1_TARIFFS;
    euro: number;
    env?: Record<string, string | undefined>;
  }> = [
    { id: "relaxing-60", euro: 70 },
    { id: "sports-60", euro: 80 },
    { id: "targeted-30", euro: 55 },
    { id: "targeted-60", euro: 85 },
    {
      id: "premium-wellness-120",
      euro: 120,
      env: { MASSAGE_V1_PREMIUM_WELLNESS_BOOKABLE: "true" },
    },
  ];

  for (const row of expected) {
    await withMassageOrdersEnabled(async () => {
      const claims: ClaimCounter = { calls: 0 };
      let saveCalls = 0;
      let notifyCalls = 0;
      const claimPayload = JSON.stringify({
        id: "__pending__",
        orderRef: "",
        pricingMode: "fixed",
        priceEuro: null,
        telegramOk: false,
        claimToken: `mw-${row.id}`,
      });
      const response = await postOrder(
        v1Body(`idem-ok-${row.id}`, { massageTariffId: row.id }),
        baseDeps(claims, {
          claimIdempotencyKeyWithToken: async () => {
            claims.calls += 1;
            return { status: "claimed" as const, claimPayload };
          },
          saveOrderToSupabase: async () => {
            saveCalls += 1;
            return {
              id: `ord-${row.id}`,
              orderRef: `HV-${row.id}`,
            };
          },
          notifyAdminAboutOrder: async () => {
            notifyCalls += 1;
          },
          generateOrderRef: () => `HV-${row.id}`,
        }),
      );
      assert.equal(response.status, 200, row.id);
      const json = (await response.json()) as {
        ok: boolean;
        priceEuro?: number | null;
      };
      assert.equal(json.ok, true, row.id);
      assert.equal(json.priceEuro, row.euro, row.id);
      assert.equal(claims.calls, 1, row.id);
      assert.equal(saveCalls, 1, row.id);
      assert.equal(notifyCalls, 1, row.id);
    }, row.env ?? {});
  }
});

test("admissible paid add-ons POST when equipment flag on", async () => {
  await withMassageOrdersEnabled(
    async () => {
      const claims: ClaimCounter = { calls: 0 };
      let saveCalls = 0;
      const claimPayload = JSON.stringify({
        id: "__pending__",
        orderRef: "",
        pricingMode: "fixed",
        priceEuro: null,
        telegramOk: false,
        claimToken: "mw-addons",
      });
      const response = await postOrder(
        v1Body("idem-ok-addons", {
          wellnessEquipmentIds: ["foot-system", "eye-system"],
        }),
        baseDeps(claims, {
          claimIdempotencyKeyWithToken: async () => {
            claims.calls += 1;
            return { status: "claimed" as const, claimPayload };
          },
          saveOrderToSupabase: async () => {
            saveCalls += 1;
            return { id: "ord-addons", orderRef: "HV-ADD" };
          },
          notifyAdminAboutOrder: async () => undefined,
          generateOrderRef: () => "HV-ADD",
        }),
      );
      assert.equal(response.status, 200);
      const json = (await response.json()) as {
        ok: boolean;
        priceEuro?: number | null;
      };
      assert.equal(json.ok, true);
      assert.equal(json.priceEuro, 105);
      assert.equal(claims.calls, 1);
      assert.equal(saveCalls, 1);
    },
    { MASSAGE_V1_EQUIPMENT_BOOKABLE: "true" },
  );
});

test("saved Premium replay after Premium disabled", async () => {
  // Orders flag stays on; only Premium feature flag is off (isolates replay vs live gate).
  await withMassageOrdersEnabled(
    async () => {
      const idempotencyKey = "idem-replay-prem-off";
      const fp = v1Fingerprint("premium-wellness-120");
      const persisted = {
        id: "ord-prem-1",
        orderRef: "HV-PREM",
        pricingMode: "fixed" as const,
        priceEuro: 120,
        requestFingerprint: fp,
      };
      const claims: ClaimCounter = { calls: 0 };
      let pricingCalls = 0;
      let saveCalls = 0;
      let notifyCalls = 0;
      const response = await postOrder(
        v1Body(idempotencyKey, {
          massageTariffId: "premium-wellness-120",
        }),
        baseDeps(claims, {
          getIdempotentOrder: async () => ({
            id: persisted.id,
            orderRef: persisted.orderRef,
            pricingMode: persisted.pricingMode,
            priceEuro: persisted.priceEuro,
            telegramOk: true,
          }),
          findOrderByIdempotencyKey: async () => persisted,
          resolveOrderPricing: async () => {
            pricingCalls += 1;
            throw new Error("must not price replay");
          },
          saveOrderToSupabase: async () => {
            saveCalls += 1;
            throw new Error("must not save");
          },
          notifyAdminAboutOrder: async () => {
            notifyCalls += 1;
          },
        }),
      );
      assert.equal(response.status, 200);
      const json = (await response.json()) as {
        ok: boolean;
        orderRef: string;
        priceEuro: number;
      };
      assert.equal(json.ok, true);
      assert.equal(json.orderRef, "HV-PREM");
      assert.equal(json.priceEuro, 120);
      assert.equal(claims.calls, 0);
      assert.equal(pricingCalls, 0);
      assert.equal(saveCalls, 0);
      assert.equal(notifyCalls, 0);
    },
    { MASSAGE_V1_PREMIUM_WELLNESS_BOOKABLE: undefined },
  );
});

test("saved equipment replay after equipment disabled", async () => {
  // Orders flag stays on; only equipment feature flag is off.
  await withMassageOrdersEnabled(
    async () => {
      const idempotencyKey = "idem-replay-equip-off";
      const fp = v1FingerprintWithEquipment("relaxing-60", ["foot-system"]);
      const persisted = {
        id: "ord-eq-1",
        orderRef: "HV-EQ1",
        pricingMode: "fixed" as const,
        priceEuro: 90,
        requestFingerprint: fp,
      };
      const claims: ClaimCounter = { calls: 0 };
      let pricingCalls = 0;
      let saveCalls = 0;
      let notifyCalls = 0;
      const response = await postOrder(
        v1Body(idempotencyKey, {
          wellnessEquipmentIds: ["foot-system"],
        }),
        baseDeps(claims, {
          getIdempotentOrder: async () => ({
            id: persisted.id,
            orderRef: persisted.orderRef,
            pricingMode: persisted.pricingMode,
            priceEuro: persisted.priceEuro,
            telegramOk: true,
          }),
          findOrderByIdempotencyKey: async () => persisted,
          resolveOrderPricing: async () => {
            pricingCalls += 1;
            throw new Error("must not price replay");
          },
          saveOrderToSupabase: async () => {
            saveCalls += 1;
            throw new Error("must not save");
          },
          notifyAdminAboutOrder: async () => {
            notifyCalls += 1;
          },
        }),
      );
      assert.equal(response.status, 200);
      const json = (await response.json()) as {
        ok: boolean;
        orderRef: string;
        priceEuro: number;
      };
      assert.equal(json.ok, true);
      assert.equal(json.orderRef, "HV-EQ1");
      assert.equal(json.priceEuro, 90);
      assert.equal(claims.calls, 0);
      assert.equal(pricingCalls, 0);
      assert.equal(saveCalls, 0);
      assert.equal(notifyCalls, 0);
    },
    { MASSAGE_V1_EQUIPMENT_BOOKABLE: undefined },
  );
});

test("isValidCivilServiceDate rejects impossible calendar days", () => {
  assert.equal(isValidCivilServiceDate("2026-02-30"), false);
  assert.equal(isValidCivilServiceDate("2026-02-29"), false);
  assert.equal(isValidCivilServiceDate("2026-04-31"), false);
  assert.equal(isValidCivilServiceDate("2026-00-15"), false);
  assert.equal(isValidCivilServiceDate("2026-13-01"), false);
  assert.equal(isValidCivilServiceDate("2026-01-00"), false);
  assert.equal(isValidCivilServiceDate("2026-01-32"), false);
  assert.equal(isValidCivilServiceDate("0000-01-01"), false);
  assert.equal(isValidCivilServiceDate("2028-02-29"), true);
  assert.equal(isValidCivilServiceDate("2026-12-01"), true);
  assert.equal(isValidCivilServiceDate("2024-02-29"), true);
  // JS Date normalizes overflow — must not be used as validity oracle.
  const normalized = new Date(Date.UTC(2026, 1, 30));
  assert.equal(normalized.getUTCMonth(), 2);
  assert.equal(isValidCivilServiceDate("2026-02-30"), false);
});

test("new massage rejects impossible calendar dates before claim", async () => {
  const cases: Array<{ date: string; label: string }> = [
    { date: "2026-02-30", label: "Feb 30" },
    { date: "2026-02-29", label: "non-leap Feb 29" },
    { date: "2026-04-31", label: "Apr 31" },
    { date: "2026-00-10", label: "month 00" },
    { date: "2026-13-10", label: "month 13" },
    { date: "2026-01-00", label: "day 00" },
    { date: "2026-01-32", label: "day 32" },
  ];

  for (const row of cases) {
    await withMassageOrdersEnabled(async () => {
      await expectRejectZeroClaim(
        v1Body(`idem-bad-date-${row.date}`, { date: row.date }),
        /дат/i,
      );
    });
  }
});

test("new massage accepts leap day 2028-02-29 and claims once", async () => {
  await withMassageOrdersEnabled(async () => {
    const claims: ClaimCounter = { calls: 0 };
    let saveCalls = 0;
    let notifyCalls = 0;
    const claimPayload = JSON.stringify({
      id: "__pending__",
      orderRef: "",
      pricingMode: "fixed",
      priceEuro: null,
      telegramOk: false,
      claimToken: "mw-leap",
    });
    const response = await postOrder(
      v1Body("idem-leap-2028", { date: "2028-02-29" }),
      baseDeps(claims, {
        claimIdempotencyKeyWithToken: async () => {
          claims.calls += 1;
          return { status: "claimed" as const, claimPayload };
        },
        saveOrderToSupabase: async (order) => {
          saveCalls += 1;
          assert.equal((order as { date?: string }).date, "2028-02-29");
          return { id: "ord-leap", orderRef: "HV-LEAP" };
        },
        notifyAdminAboutOrder: async () => {
          notifyCalls += 1;
        },
        generateOrderRef: () => "HV-LEAP",
      }),
    );
    assert.equal(response.status, 200);
    const json = (await response.json()) as { ok: boolean; priceEuro?: number };
    assert.equal(json.ok, true);
    assert.equal(json.priceEuro, 70);
    assert.equal(claims.calls, 1);
    assert.equal(saveCalls, 1);
    assert.equal(notifyCalls, 1);
  });
});

test("historical invalid-date fingerprint replay still works without claim", async () => {
  // Replay must not re-apply live calendar admission (historical compatibility).
  const idempotencyKey = "idem-replay-bad-date";
  const fp = buildOrderRequestFingerprint({
    name: "Test User",
    phone: "+351900000000",
    service: "massage",
    date: "2026-02-30",
    preferredTime: "10:00",
    streetAddress: "Rua Test 1",
    city: "Lisboa",
    apartmentFloor: null,
    accessInstructions: null,
    details: null,
    problemDescription: null,
    massageCategory: null,
    rooms: null,
    massageMinutes: null,
    repairPhotoPaths: [],
    massageVersion: "v1",
    massageTariffId: "relaxing-60",
  });
  const persisted = {
    id: "ord-hist-date",
    orderRef: "HV-HISTD",
    pricingMode: "fixed" as const,
    priceEuro: 70,
    requestFingerprint: fp,
  };
  const claims: ClaimCounter = { calls: 0 };

  await withMassageOrdersEnabled(async () => {
    const response = await postOrder(
      v1Body(idempotencyKey, { date: "2026-02-30" }),
      baseDeps(claims, {
        getIdempotentOrder: async () => ({
          id: persisted.id,
          orderRef: persisted.orderRef,
          pricingMode: persisted.pricingMode,
          priceEuro: persisted.priceEuro,
          telegramOk: true,
        }),
        findOrderByIdempotencyKey: async () => persisted,
      }),
    );
    assert.equal(response.status, 200);
    const json = (await response.json()) as { ok: boolean; orderRef: string };
    assert.equal(json.ok, true);
    assert.equal(json.orderRef, "HV-HISTD");
    assert.equal(claims.calls, 0);
  });
});

test("isPostgresTextRepresentable rejects U+0000 and unpaired surrogates", () => {
  assert.equal(isPostgresTextRepresentable("ok"), true);
  assert.equal(isPostgresTextRepresentable("João São Brás"), true);
  assert.equal(isPostgresTextRepresentable("Олександр"), true);
  assert.equal(isPostgresTextRepresentable("Test 🙂"), true);
  assert.equal(isPostgresTextRepresentable("a\u0000b"), false);
  assert.equal(isPostgresTextRepresentable("\u0000"), false);
  assert.equal(isPostgresTextRepresentable("\uD800"), false);
  assert.equal(isPostgresTextRepresentable("\uDC00"), false);
  assert.equal(isPostgresTextRepresentable("\uD800\uDC00"), true);
  assert.equal(isPostgresJsonValueRepresentable({ a: "x\u0000" }), false);
  assert.equal(isPostgresJsonValueRepresentable({ a: Number.NaN }), false);
  assert.equal(isPostgresJsonValueRepresentable({ a: 70, b: "ok" }), true);
});

test("new massage rejects U+0000 in stored user text fields before claim", async () => {
  const nul = "\u0000";
  const cases: Array<{ field: string; body: Record<string, unknown> }> = [
    { field: "name", body: { name: `Ana${nul}Silva` } },
    { field: "phone", body: { phone: `+351900${nul}000000` } },
    { field: "streetAddress", body: { streetAddress: `Rua${nul}Test 1` } },
    { field: "city", body: { city: `Lis${nul}boa` } },
    {
      field: "apartmentFloor",
      body: { apartmentFloor: `2${nul}A` },
    },
    {
      field: "accessInstructions",
      body: { accessInstructions: `code${nul}1234` },
    },
    { field: "details", body: { details: `note${nul}x` } },
  ];

  for (const row of cases) {
    await withMassageOrdersEnabled(async () => {
      await expectRejectZeroClaim(
        v1Body(`idem-nul-${row.field}`, row.body),
        /символ|Некорректн/i,
      );
    });
  }
});

test("new massage rejects unpaired surrogate in name before claim", async () => {
  await withMassageOrdersEnabled(async () => {
    await expectRejectZeroClaim(
      v1Body("idem-surrogate-name", { name: `Bad\uD800Name` }),
      /символ|Некорректн/i,
    );
  });
});

test("new massage accepts Portuguese, Cyrillic, and supplementary Unicode", async () => {
  const positives: Array<{
    key: string;
    body: Record<string, unknown>;
  }> = [
    {
      key: "idem-pt-diacritics",
      body: {
        name: "João São Brás",
        streetAddress: "Rua 25 de Abril, nº 10",
        city: "Faro",
        details: "Portão azul — atenção ao cão",
      },
    },
    {
      key: "idem-cyrillic",
      body: {
        name: "Олександр Коваленко",
        streetAddress: "вул. Шевченка 1",
        city: "Лісабон",
        accessInstructions: "код 4821",
      },
    },
    {
      key: "idem-supplementary",
      body: {
        name: "Maria 🙂",
        details: "Family 👨‍👩‍👧‍👦 welcome",
      },
    },
  ];

  for (const row of positives) {
    await withMassageOrdersEnabled(async () => {
      const claims: ClaimCounter = { calls: 0 };
      let saveCalls = 0;
      const claimPayload = JSON.stringify({
        id: "__pending__",
        orderRef: "",
        pricingMode: "fixed",
        priceEuro: null,
        telegramOk: false,
        claimToken: `mw-${row.key}`,
      });
      const response = await postOrder(
        v1Body(row.key, row.body),
        baseDeps(claims, {
          claimIdempotencyKeyWithToken: async () => {
            claims.calls += 1;
            return { status: "claimed" as const, claimPayload };
          },
          saveOrderToSupabase: async () => {
            saveCalls += 1;
            return { id: `ord-${row.key}`, orderRef: "HV-UNI" };
          },
          notifyAdminAboutOrder: async () => undefined,
          generateOrderRef: () => "HV-UNI",
        }),
      );
      assert.equal(response.status, 200, row.key);
      const json = (await response.json()) as { ok: boolean };
      assert.equal(json.ok, true, row.key);
      assert.equal(claims.calls, 1, row.key);
      assert.equal(saveCalls, 1, row.key);
    });
  }
});
