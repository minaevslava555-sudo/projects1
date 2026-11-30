import assert from "node:assert/strict";
import { test } from "node:test";
import { formatOrderBrief, formatOrderDetail, type OpsOrderRow } from "./orders-admin";

const order: OpsOrderRow = {
  id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  order_ref: "HV-9",
  name: "João",
  phone: "+351911",
  service: "repair",
  price_euro: null,
  pricing_mode: "quote",
  quote_euro: 90,
  service_date: "2026-08-02",
  preferred_time: "14:00",
  street_address: "Av. Liberdade",
  city: "Lisbon",
  apartment_floor: "3",
  status: "new",
  problem_description: "leak",
  details: null,
  internal_notes: "call first",
  assigned_staff_id: null,
  telegram_notified_at: null,
  confirmed_at: null,
  created_at: "2026-08-01T10:00:00Z",
  hours: null,
  massage_minutes: null,
  pricing_snapshot: null,
};

test("formatOrderBrief includes ref service status", () => {
  const brief = formatOrderBrief(order);
  assert.match(brief, /HV-9/);
  assert.match(brief, /repair/);
  assert.match(brief, /new/);
});

test("formatOrderDetail includes quote and notes", () => {
  const detail = formatOrderDetail(order);
  assert.match(detail, /Quote: 90 EUR/);
  assert.match(detail, /Заметки: call first/);
  assert.match(detail, /Проблема: leak/);
});
