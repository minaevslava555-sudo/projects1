import assert from "node:assert/strict";
import { test } from "node:test";
import { formatFinanceSummary, formatStatsSummary } from "./ops-finance";

test("formatFinanceSummary uses booked value not received revenue", () => {
  const text = formatFinanceSummary({
    fromDate: "2026-01-01",
    toDate: "2026-01-31",
    newCount: 1,
    confirmedCount: 2,
    doneCount: 1,
    cancelledCount: 1,
    estimatedOrderValueEuro: 40,
    confirmedBookedValueEuro: 200,
    completedServiceValueEuro: 90,
    cancelledOrderValueEuro: 50,
    actualReceivedPaymentsEuro: null,
    quotePendingCount: 1,
    quoteSetCount: 1,
    quoteSetEuro: 50,
  });
  assert.match(text, /Забронировано \(confirmed\): 2 · 200 EUR/);
  assert.match(text, /Выполнено \(done\): 1 · 90 EUR/);
  assert.match(text, /Фактически полученные платежи: не учитываются/);
  assert.doesNotMatch(text, /выручка ≈/);
});

test("formatStatsSummary lists buckets", () => {
  const text = formatStatsSummary({
    todayOrders: 1,
    tomorrowOrders: 2,
    newOrders: 3,
    confirmedOrders: 4,
    doneLast7Days: 5,
  });
  assert.match(text, /Сегодня: 1/);
  assert.match(text, /Выполнено за 7 дней: 5/);
});
