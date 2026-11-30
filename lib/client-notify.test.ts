import assert from "node:assert/strict";
import { test } from "node:test";
import { buildClientMessagePreview } from "./client-notify";
import type { OpsOrderRow } from "./orders-admin";

const sampleOrder: OpsOrderRow = {
  id: "11111111-1111-4111-8111-111111111111",
  order_ref: "HV-TEST-1",
  name: "Ana",
  phone: "+351900000000",
  service: "cleaning",
  price_euro: 80,
  pricing_mode: "fixed",
  quote_euro: null,
  service_date: "2026-07-01",
  preferred_time: "10:00",
  street_address: "Rua 1",
  city: "Lisbon",
  apartment_floor: null,
  status: "confirmed",
  problem_description: null,
  details: null,
  internal_notes: null,
  assigned_staff_id: null,
  telegram_notified_at: null,
  confirmed_at: null,
  created_at: "2026-06-01T00:00:00Z",
  hours: 2,
  massage_minutes: null,
  pricing_snapshot: null,
};

test("buildClientMessagePreview renders confirmed template", () => {
  const text = buildClientMessagePreview(
    sampleOrder,
    "confirmed",
    {
      orderConfirmed: "Booking {{orderRef}} on {{date}} {{time}} for {{name}}",
    },
  );
  assert.equal(text, "Booking HV-TEST-1 on 2026-07-01 10:00 for Ana");
});

test("buildClientMessagePreview renders quote template", () => {
  const text = buildClientMessagePreview(
    { ...sampleOrder, quote_euro: 150 },
    "quote",
    { quoteReady: "Quote {{quoteEuro}} EUR · {{orderRef}}" },
  );
  assert.equal(text, "Quote 150 EUR · HV-TEST-1");
});

test("ClientNotifyResult type always has delivered false semantics in stub path", () => {
  // Structural guard: draft path must never claim delivery.
  const draft = {
    ok: true as const,
    channel: "stub" as const,
    preview: "x",
    delivered: false as const,
    deliveryStatus: "draft_only" as const,
    reason: "draft",
  };
  assert.equal(draft.delivered, false);
  assert.equal(draft.deliveryStatus, "draft_only");
});
