import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatSchedule,
  STAFF_SCHEDULE_ORDER_SELECT,
} from "./staff";

test("STAFF_SCHEDULE_ORDER_SELECT disambiguates orders→staff via assigned_staff FK", () => {
  assert.match(
    STAFF_SCHEDULE_ORDER_SELECT,
    /projects1_staff!projects1_orders_assigned_staff_fk\(full_name\)/,
  );
  assert.doesNotMatch(
    STAFF_SCHEDULE_ORDER_SELECT,
    /projects1_staff\(full_name\)/,
  );
  assert.match(STAFF_SCHEDULE_ORDER_SELECT, /assigned_staff_id/);
  assert.match(STAFF_SCHEDULE_ORDER_SELECT, /order_ref/);
  assert.match(STAFF_SCHEDULE_ORDER_SELECT, /preferred_time/);
});

test("formatSchedule keeps brief row layout", () => {
  const text = formatSchedule("2026-12-20", [
    {
      staffName: "TEST Cleaner 01",
      orderRef: "HV-PDF9QZ",
      service: "cleaning",
      preferredTime: "14:00",
      status: "confirmed",
    },
  ]);
  assert.match(text, /Расписание на 2026-12-20/);
  assert.match(text, /14:00 TEST Cleaner 01 — cleaning #HV-PDF9QZ \[confirmed\]/);
});
