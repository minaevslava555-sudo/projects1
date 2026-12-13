import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildOrderMessage,
  notifyAdminAboutOrder,
  type OrderNotification,
} from "./telegram-notify";

const baseOrder: OrderNotification = {
  name: "Test User",
  phone: "+351900000000",
  service: "Massage / Массаж",
  pricingMode: "fixed",
  priceEuro: 90,
  orderRef: "HV-MW01",
  date: "2026-12-01",
  preferredTime: "10:00",
  streetAddress: "Rua Test 1",
  city: "Lisboa",
};

test("legacy massage telegram keeps minutes/category/details format", () => {
  const text = buildOrderMessage({
    ...baseOrder,
    priceEuro: 45,
    massageMinutes: 60,
    massageCategory: "Relaxing Massage",
    details: "Relaxing Massage · 60 min session",
  });

  assert.match(text, /💶 Итого:/);
  assert.match(text, /🧘 Длительность: 60 мин/);
  assert.match(text, /🧴 Тип массажа: Relaxing Massage/);
  assert.match(text, /📋 Расчёт: Relaxing Massage · 60 min session/);
  assert.doesNotMatch(text, /Общая длительность визита/);
  assert.doesNotMatch(text, /Базовая длительность/);
});

test("Massage v1 telegram uses pricing snapshot for tariff, durations, equipment and total", () => {
  const text = buildOrderMessage({
    ...baseOrder,
    // Column semantics unchanged: base minutes may still be passed.
    massageMinutes: 60,
    massageCategory: "relaxing-60",
    details: "should not appear for v1",
    pricingSnapshot: {
      service: "massage",
      massageVersion: "v1",
      catalogVersion: "v1",
      quoteRevision: "2026-11-25-mw-v1",
      tariffId: "relaxing-60",
      baseDurationMin: 60,
      basePriceCents: 7000,
      equipment: [
        {
          id: "foot-system",
          priceCents: 2000,
          extraBookingMin: 30,
          included: false,
        },
      ],
      includedEquipment: [],
      totalSessionMinutes: 90,
      priceCents: 9000,
      priceEuro: 90,
    },
  });

  assert.match(text, /🧴 Тариф: relaxing-60/);
  assert.match(text, /🧘 Базовая длительность: 60 мин/);
  assert.match(text, /🧴 Доп\. оборудование: foot-system/);
  assert.match(text, /⏱ Общая длительность визита: 90 мин/);
  assert.match(text, /💶 Итого:/);
  assert.match(text, /90/);
  assert.doesNotMatch(text, /Тип массажа/);
  assert.doesNotMatch(text, /Длительность: 60 мин/);
  assert.doesNotMatch(text, /should not appear for v1/);
  assert.doesNotMatch(text, /Включено \(Premium Wellness\)/);
});

test("Massage v1 Premium telegram lists included equipment without extras", () => {
  const text = buildOrderMessage({
    ...baseOrder,
    priceEuro: 120,
    massageMinutes: 120,
    massageCategory: "premium-wellness-120",
    pricingSnapshot: {
      service: "massage",
      massageVersion: "v1",
      tariffId: "premium-wellness-120",
      baseDurationMin: 120,
      basePriceCents: 12000,
      equipment: [],
      includedEquipment: [
        "foot-system",
        "eye-system",
        "moxi",
        "top-relax",
      ],
      totalSessionMinutes: 120,
      priceCents: 12000,
      priceEuro: 120,
    },
  });

  assert.match(text, /🧴 Тариф: premium-wellness-120/);
  assert.match(text, /🧘 Базовая длительность: 120 мин/);
  assert.match(
    text,
    /✨ Включено \(Premium Wellness\): foot-system, eye-system, moxi, top-relax/,
  );
  assert.match(text, /⏱ Общая длительность визита: 120 мин/);
  assert.doesNotMatch(text, /Доп\. оборудование/);
});

test("Massage v1 total prefers snapshot priceEuro over order.priceEuro", () => {
  const text = buildOrderMessage({
    ...baseOrder,
    priceEuro: 1,
    pricingSnapshot: {
      massageVersion: "v1",
      tariffId: "sports-60",
      baseDurationMin: 60,
      totalSessionMinutes: 60,
      priceEuro: 80,
      equipment: [],
      includedEquipment: [],
    },
  });

  assert.match(text, /🧴 Тариф: sports-60/);
  assert.match(text, /80/);
  assert.doesNotMatch(text, /Итого:.*1[,.]00/);
});

test("cleaning telegram format unchanged", () => {
  const text = buildOrderMessage({
    name: "Test User",
    phone: "+351900000000",
    service: "Cleaning / Уборка",
    pricingMode: "fixed",
    priceEuro: 60,
    orderRef: "HV-CL01",
    rooms: 2,
    hours: 3,
    workers: 1,
    details: "2 room(s) require ~3 hours and 1 cleaner(s)",
    date: "2026-12-01",
    preferredTime: "10:00",
    streetAddress: "Rua Test 1",
    city: "Lisboa",
  });

  assert.match(text, /🏠 Комнаты: 2/);
  assert.match(text, /⏱ Часы: 3/);
  assert.match(text, /👥 Специалисты: 1/);
  assert.match(text, /📋 Расчёт:/);
  assert.doesNotMatch(text, /Тариф:/);
  assert.doesNotMatch(text, /Общая длительность визита/);
});

test("repair quote telegram format unchanged", () => {
  const text = buildOrderMessage({
    name: "Test User",
    phone: "+351900000000",
    service: "Home Repairs / Ремонт",
    pricingMode: "quote",
    priceEuro: null,
    orderRef: "HV-RP01",
    problemDescription: "Leak under sink",
    repairPhotoCount: 2,
    details: "Home repair quote request",
  });

  assert.match(text, /quote \(цена после осмотра\)/);
  assert.match(text, /🛠 Проблема: Leak under sink/);
  assert.match(text, /📷 Фото ремонта: 2/);
  assert.doesNotMatch(text, /Тариф:/);
});

test("notifyAdminAboutOrder sends sendMessage without ops inline buttons", async () => {
  const previousDisabled = process.env.TELEGRAM_NOTIFY_DISABLED;
  const previousToken = process.env.TOKEN_TELEGRAM;
  const previousAdmin = process.env.TELEGRAM_ADMIN_CHAT_ID;
  const previousVercel = process.env.VERCEL;
  const previousVercelEnv = process.env.VERCEL_ENV;
  const previousFetch = globalThis.fetch;

  delete process.env.TELEGRAM_NOTIFY_DISABLED;
  process.env.TOKEN_TELEGRAM = "test-token";
  process.env.TELEGRAM_ADMIN_CHAT_ID = "999";
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "production";

  const captured: { url?: string; payload?: unknown } = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.url = String(input);
    captured.payload = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    await notifyAdminAboutOrder({
      name: "Ana",
      phone: "+3519",
      service: "Cleaning",
      pricingMode: "fixed",
      priceEuro: 40,
      orderRef: "HV-KBD",
      orderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });
    assert.ok(captured.url?.includes("/sendMessage"));
    assert.ok(captured.payload && typeof captured.payload === "object");
    const payload = captured.payload as { reply_markup?: unknown; text?: string };
    assert.equal(payload.reply_markup, undefined);
    assert.match(payload.text ?? "", /HV-KBD/);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousDisabled === undefined) delete process.env.TELEGRAM_NOTIFY_DISABLED;
    else process.env.TELEGRAM_NOTIFY_DISABLED = previousDisabled;
    if (previousToken === undefined) delete process.env.TOKEN_TELEGRAM;
    else process.env.TOKEN_TELEGRAM = previousToken;
    if (previousAdmin === undefined) delete process.env.TELEGRAM_ADMIN_CHAT_ID;
    else process.env.TELEGRAM_ADMIN_CHAT_ID = previousAdmin;
    if (previousVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercel;
    if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousVercelEnv;
  }
});

test("Preview skips notifyAdminAboutOrder without Telegram HTTP", async () => {
  const previous = {
    disabled: process.env.TELEGRAM_NOTIFY_DISABLED,
    token: process.env.TOKEN_TELEGRAM,
    admin: process.env.TELEGRAM_ADMIN_CHAT_ID,
    vercel: process.env.VERCEL,
    vercelEnv: process.env.VERCEL_ENV,
  };
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("Telegram API must not be called on Preview");
  }) as typeof fetch;

  delete process.env.TELEGRAM_NOTIFY_DISABLED;
  process.env.TOKEN_TELEGRAM = "test-token";
  process.env.TELEGRAM_ADMIN_CHAT_ID = "999";
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "preview";

  try {
    await notifyAdminAboutOrder({
      ...baseOrder,
      service: "Cleaning / Уборка",
      pricingMode: "fixed",
      priceEuro: 40,
      orderRef: "HV-CL-PREVIEW",
    });
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous.disabled === undefined) delete process.env.TELEGRAM_NOTIFY_DISABLED;
    else process.env.TELEGRAM_NOTIFY_DISABLED = previous.disabled;
    if (previous.token === undefined) delete process.env.TOKEN_TELEGRAM;
    else process.env.TOKEN_TELEGRAM = previous.token;
    if (previous.admin === undefined) delete process.env.TELEGRAM_ADMIN_CHAT_ID;
    else process.env.TELEGRAM_ADMIN_CHAT_ID = previous.admin;
    if (previous.vercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previous.vercel;
    if (previous.vercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previous.vercelEnv;
  }
});

test("DEMO skips notifyAdminAboutOrder without Telegram HTTP", async () => {
  const keys = [
    "TELEGRAM_NOTIFY_DISABLED",
    "TOKEN_TELEGRAM",
    "TELEGRAM_ADMIN_CHAT_ID",
    "VERCEL",
    "VERCEL_ENV",
    "HAVENLY_PUBLIC_DEMO",
    "NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO",
  ] as const;
  const snap: Record<string, string | undefined> = {};
  for (const key of keys) snap[key] = process.env[key];
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("Telegram API must not be called on DEMO");
  }) as typeof fetch;

  delete process.env.TELEGRAM_NOTIFY_DISABLED;
  process.env.TOKEN_TELEGRAM = "tok-fake-demo";
  process.env.TELEGRAM_ADMIN_CHAT_ID = "999";
  process.env.HAVENLY_PUBLIC_DEMO = "1";
  process.env.NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO = "1";
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  try {
    await notifyAdminAboutOrder({
      ...baseOrder,
      service: "Cleaning / Уборка",
      pricingMode: "fixed",
      priceEuro: 40,
      orderRef: "HV-CL-DEMO",
    });
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const value = snap[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("default local skips notifyAdminAboutOrder without Telegram HTTP", async () => {
  const keys = [
    "TELEGRAM_NOTIFY_DISABLED",
    "TELEGRAM_LOCAL_TEST",
    "TOKEN_TELEGRAM",
    "TELEGRAM_ADMIN_CHAT_ID",
    "VERCEL",
    "VERCEL_ENV",
  ] as const;
  const snap: Record<string, string | undefined> = {};
  for (const key of keys) snap[key] = process.env[key];
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("Telegram API must not be called on default local");
  }) as typeof fetch;

  delete process.env.TELEGRAM_NOTIFY_DISABLED;
  delete process.env.TELEGRAM_LOCAL_TEST;
  process.env.TOKEN_TELEGRAM = "test-token";
  process.env.TELEGRAM_ADMIN_CHAT_ID = "999";
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  try {
    await notifyAdminAboutOrder({
      ...baseOrder,
      service: "Cleaning / Уборка",
      pricingMode: "fixed",
      priceEuro: 40,
      orderRef: "HV-CL-LOCAL",
    });
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const value = snap[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("isolated TELEGRAM_LOCAL_TEST=1 sends sendMessage without ops buttons", async () => {
  const keys = [
    "TELEGRAM_NOTIFY_DISABLED",
    "TELEGRAM_LOCAL_TEST",
    "TOKEN_TELEGRAM",
    "TELEGRAM_ADMIN_CHAT_ID",
    "VERCEL",
    "VERCEL_ENV",
  ] as const;
  const snap: Record<string, string | undefined> = {};
  for (const key of keys) snap[key] = process.env[key];
  const previousFetch = globalThis.fetch;

  delete process.env.TELEGRAM_NOTIFY_DISABLED;
  process.env.TELEGRAM_LOCAL_TEST = "1";
  process.env.TOKEN_TELEGRAM = "test-token-local";
  process.env.TELEGRAM_ADMIN_CHAT_ID = "999";
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;

  const captured: { url?: string; payload?: unknown } = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.url = String(input);
    captured.payload = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    await notifyAdminAboutOrder({
      ...baseOrder,
      service: "Cleaning / Уборка",
      pricingMode: "fixed",
      priceEuro: 40,
      orderRef: "HV-CL-TEST",
      orderId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    assert.ok(captured.url?.includes("/sendMessage"));
    const payload = captured.payload as { reply_markup?: unknown; text?: string };
    assert.equal(payload.reply_markup, undefined);
    assert.match(payload.text ?? "", /HV-CL-TEST/);
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of keys) {
      const value = snap[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("TELEGRAM_NOTIFY_DISABLED=1 skips notifyAdminAboutOrder without Telegram HTTP", async () => {
  const { notifyAdminAboutOrder } = await import("./telegram-notify");
  const previous = process.env.TELEGRAM_NOTIFY_DISABLED;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("Telegram API must not be called when notify is disabled");
  }) as typeof fetch;

  process.env.TELEGRAM_NOTIFY_DISABLED = "1";
  try {
    await notifyAdminAboutOrder({
      ...baseOrder,
      service: "Cleaning / Уборка",
      pricingMode: "fixed",
      priceEuro: 40,
      orderRef: "HV-CL-DRY",
    });
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) {
      delete process.env.TELEGRAM_NOTIFY_DISABLED;
    } else {
      process.env.TELEGRAM_NOTIFY_DISABLED = previous;
    }
  }
});
