import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OPS_LOCK_INVERSION_FIXTURES,
  OPS_SCHEDULE_LOCK_PROTOCOL,
  sortStaffIdsForLock,
  uuidLockKeys,
} from "./ops-schedule-locks";
import { windowsOverlap } from "./ops-schedule";

test("sortStaffIdsForLock dedupes by lock key and sorts by (k1,k2)", () => {
  const a = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const b = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const c = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const sorted = sortStaffIdsForLock([a, c, b, a]);
  assert.equal(sorted.length, 3);
  const keys = sorted.map(uuidLockKeys);
  for (let i = 1; i < keys.length; i += 1) {
    const prev = keys[i - 1];
    const cur = keys[i];
    assert.ok(
      prev.k1 < cur.k1 || (prev.k1 === cur.k1 && prev.k2 <= cur.k2),
      "lock keys must be non-decreasing",
    );
  }
  assert.deepEqual(
    sortStaffIdsForLock([c, a, b]),
    sortStaffIdsForLock([b, c, a]),
  );
});

test("inversion fixtures: UUID order opposite to signed lock-key order", () => {
  const { a, b } = OPS_LOCK_INVERSION_FIXTURES;
  assert.ok(a < b, "UUID lex order A < B");
  const ka = uuidLockKeys(a);
  const kb = uuidLockKeys(b);
  const keyAFirst =
    ka.k1 < kb.k1 || (ka.k1 === kb.k1 && ka.k2 < kb.k2);
  assert.equal(keyAFirst, false, "key order must be B before A");
  assert.deepEqual(sortStaffIdsForLock([a, b]), [b, a]);
});

test("lock protocol documents DB-authoritative steps", () => {
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /advisory/i);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /READ COMMITTED/);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /EXCLUDE/i);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /fail-closed/i);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /FOR UPDATE/);
});

test("window overlap model matches half-open schedule semantics (unit)", () => {
  const a = {
    startMs: 1000,
    endMs: 2000,
    orderId: "1",
    staffId: "s",
  };
  const touching = { ...a, startMs: 2000, endMs: 3000, orderId: "2" };
  const overlapping = { ...a, startMs: 1500, endMs: 2500, orderId: "3" };
  assert.equal(windowsOverlap(a, touching), false);
  assert.equal(windowsOverlap(a, overlapping), true);
});
