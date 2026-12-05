import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addCalendarDays,
  checksumPayload,
  dateInTimezone,
  DEFAULT_OPS_SETTINGS,
  renderTemplate,
  validateOpsSettingsPayload,
} from "./ops-settings";

test("validateOpsSettingsPayload accepts defaults-shaped object", () => {
  const result = validateOpsSettingsPayload(DEFAULT_OPS_SETTINGS);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.payload.timezone, "Europe/Lisbon");
    assert.equal(result.payload.workingHours.start, "09:00");
    assert.deepEqual(result.payload.serviceCities, [
      "Faro",
      "Loulé",
      "Quarteira",
      "Vilamoura",
      "Almancil",
      "Albufeira",
    ]);
  }
});

test("validateOpsSettingsPayload rejects secret-like keys", () => {
  const result = validateOpsSettingsPayload({
    ...DEFAULT_OPS_SETTINGS,
    API_TOKEN: "nope",
  });
  assert.equal(result.ok, false);
});

test("validateOpsSettingsPayload rejects bad working hours", () => {
  const result = validateOpsSettingsPayload({
    ...DEFAULT_OPS_SETTINGS,
    workingHours: { start: "9:00", end: "19:00" },
  });
  assert.equal(result.ok, false);
});

test("validateOpsSettingsPayload rejects non-Lisbon timezone", () => {
  const result = validateOpsSettingsPayload({
    ...DEFAULT_OPS_SETTINGS,
    timezone: "UTC",
    workingHours: { start: "10:00", end: "22:00" },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error, /timezone must be Europe\/Lisbon/);
  }
  // Rejection must not be confused with accepting defaults that would
  // silently replace custom working hours 10:00–22:00 with 09:00–19:00.
});

test("validateOpsSettingsPayload keeps custom working hours under Lisbon", () => {
  const result = validateOpsSettingsPayload({
    ...DEFAULT_OPS_SETTINGS,
    timezone: "Europe/Lisbon",
    workingHours: { start: "10:00", end: "22:00" },
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.payload.workingHours, {
      start: "10:00",
      end: "22:00",
    });
  }
});

test("UTC draft validation fails without masking working hours", () => {
  const result = validateOpsSettingsPayload({
    ...DEFAULT_OPS_SETTINGS,
    timezone: "UTC",
    workingHours: { start: "10:00", end: "22:00" },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error, /timezone must be Europe\/Lisbon/);
  }
});

test("renderTemplate substitutes placeholders", () => {
  assert.equal(
    renderTemplate("Hi {{name}} #{{orderRef}}", { name: "Ana", orderRef: "HV-1" }),
    "Hi Ana #HV-1",
  );
});

test("dateInTimezone and addCalendarDays are stable", () => {
  const iso = dateInTimezone(new Date("2026-06-15T12:00:00Z"), "UTC");
  assert.equal(iso, "2026-06-15");
  assert.equal(addCalendarDays(iso, 1), "2026-06-16");
  assert.equal(addCalendarDays(iso, -1), "2026-06-14");
});

test("checksumPayload is deterministic", () => {
  assert.equal(
    checksumPayload(DEFAULT_OPS_SETTINGS),
    checksumPayload({ ...DEFAULT_OPS_SETTINGS }),
  );
});
