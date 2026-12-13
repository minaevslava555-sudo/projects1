import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isTelegramNotifyDisabled,
  shouldHandleTelegramUpdates,
  shouldRegisterTelegramWebhook,
  shouldSendCommercialTelegramNotify,
  shouldStartTelegramFromInstrumentation,
  shouldStartTelegramPolling,
  type TelegramRuntimeEnv,
} from "@/lib/telegram-runtime";

function env(partial: TelegramRuntimeEnv): TelegramRuntimeEnv {
  return partial;
}

const prod = env({
  TOKEN_TELEGRAM: "tok",
  VERCEL: "1",
  VERCEL_ENV: "production",
});

const preview = env({
  TOKEN_TELEGRAM: "tok",
  VERCEL: "1",
  VERCEL_ENV: "preview",
});

const local = env({
  TOKEN_TELEGRAM: "tok",
});

const localTest = env({
  TOKEN_TELEGRAM: "tok",
  TELEGRAM_LOCAL_TEST: "1",
});

test("TELEGRAM_NOTIFY_DISABLED=1 disables notify helper", () => {
  assert.equal(isTelegramNotifyDisabled(env({})), false);
  assert.equal(
    isTelegramNotifyDisabled(env({ TELEGRAM_NOTIFY_DISABLED: "1" })),
    true,
  );
  assert.equal(
    isTelegramNotifyDisabled(env({ TELEGRAM_NOTIFY_DISABLED: "true" })),
    false,
  );
});

test("webhook registration is denied in every environment", () => {
  assert.equal(shouldRegisterTelegramWebhook(prod), false);
  assert.equal(shouldRegisterTelegramWebhook(preview), false);
  assert.equal(shouldRegisterTelegramWebhook(local), false);
  assert.equal(shouldRegisterTelegramWebhook(localTest), false);
});

test("instrumentation never starts Telegram polling or webhook", () => {
  assert.equal(shouldStartTelegramFromInstrumentation(prod), false);
  assert.equal(shouldStartTelegramFromInstrumentation(local), false);
  assert.equal(shouldStartTelegramFromInstrumentation(localTest), false);
  assert.equal(shouldStartTelegramFromInstrumentation(preview), false);
});

test("inbound Telegram administration is denied at server level", () => {
  assert.equal(shouldHandleTelegramUpdates(prod), false);
  assert.equal(shouldHandleTelegramUpdates(local), false);
  assert.equal(shouldHandleTelegramUpdates(localTest), false);
  assert.equal(shouldHandleTelegramUpdates(preview), false);
});

test("inbound polling is denied in every environment including npm run bot", () => {
  assert.equal(shouldStartTelegramPolling(local), false);
  assert.equal(shouldStartTelegramPolling(localTest), false);
  assert.equal(shouldStartTelegramPolling(prod), false);
  assert.equal(shouldStartTelegramPolling(preview), false);
  assert.equal(shouldStartTelegramPolling(env({})), false);
});

test("commercial notify allows Production; default local is silent", () => {
  assert.equal(shouldSendCommercialTelegramNotify(prod), true);
  assert.equal(shouldSendCommercialTelegramNotify(local), false);
  assert.equal(shouldSendCommercialTelegramNotify(localTest), true);
  assert.equal(shouldSendCommercialTelegramNotify(preview), false);
  assert.equal(
    shouldSendCommercialTelegramNotify(
      env({
        TOKEN_TELEGRAM: "tok",
        TELEGRAM_LOCAL_TEST: "true",
      }),
    ),
    false,
  );
  assert.equal(
    shouldSendCommercialTelegramNotify(
      env({
        TOKEN_TELEGRAM: "tok",
        VERCEL: "1",
        VERCEL_ENV: "preview",
        TELEGRAM_LOCAL_TEST: "1",
      }),
    ),
    false,
  );
  assert.equal(
    shouldSendCommercialTelegramNotify(
      env({
        TOKEN_TELEGRAM: "tok",
        VERCEL: "1",
      }),
    ),
    false,
  );
  assert.equal(
    shouldSendCommercialTelegramNotify(
      env({
        TOKEN_TELEGRAM: "tok",
        VERCEL: "1",
        VERCEL_ENV: "production",
        TELEGRAM_NOTIFY_DISABLED: "1",
      }),
    ),
    false,
  );
});

test("DEMO local dual flags deny Telegram even with fake token (no network)", () => {
  const demoLocal = env({
    TOKEN_TELEGRAM: "tok-fake-demo-local",
    TELEGRAM_LOCAL_TEST: "1",
    HAVENLY_PUBLIC_DEMO: "1",
    NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
  });
  assert.equal(shouldRegisterTelegramWebhook(demoLocal), false);
  assert.equal(shouldStartTelegramPolling(demoLocal), false);
  assert.equal(shouldHandleTelegramUpdates(demoLocal), false);
  assert.equal(shouldSendCommercialTelegramNotify(demoLocal), false);

  const demoVacuum = env({
    HAVENLY_PUBLIC_DEMO: "1",
    NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
  });
  assert.equal(shouldRegisterTelegramWebhook(demoVacuum), false);
  assert.equal(shouldStartTelegramPolling(demoVacuum), false);
  assert.equal(shouldHandleTelegramUpdates(demoVacuum), false);
  assert.equal(shouldSendCommercialTelegramNotify(demoVacuum), false);
});

test("DEMO + VERCEL_ENV=production + fake token denies register/handle/poll/notify", () => {
  const demoProd = env({
    TOKEN_TELEGRAM: "tok-fake-demo-prod",
    VERCEL: "1",
    VERCEL_ENV: "production",
    VERCEL_PROJECT_ID: "prj_havenly_demo_test_001",
    HAVENLY_PUBLIC_DEMO: "1",
    NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
    HAVENLY_DEMO_PROJECT_ID: "prj_havenly_demo_test_001",
  });
  assert.equal(shouldRegisterTelegramWebhook(demoProd), false);
  assert.equal(shouldStartTelegramPolling(demoProd), false);
  assert.equal(shouldHandleTelegramUpdates(demoProd), false);
  assert.equal(shouldSendCommercialTelegramNotify(demoProd), false);
});

test("invalid flag mismatch denies Telegram regardless of VERCEL_ENV", () => {
  const mismatch = env({
    TOKEN_TELEGRAM: "tok-fake-mismatch",
    VERCEL: "1",
    VERCEL_ENV: "production",
    HAVENLY_PUBLIC_DEMO: "1",
  });
  assert.equal(shouldRegisterTelegramWebhook(mismatch), false);
  assert.equal(shouldStartTelegramPolling(mismatch), false);
  assert.equal(shouldHandleTelegramUpdates(mismatch), false);
  assert.equal(shouldSendCommercialTelegramNotify(mismatch), false);
});
