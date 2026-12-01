import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OPS_SCHEDULE_LOCK_PROTOCOL,
  sortStaffIdsForLock,
} from "./ops-schedule-locks";
import { windowsOverlap } from "./ops-schedule";

test("sortStaffIdsForLock is deterministic and dedupes", () => {
  const a = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const b = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const c = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  assert.deepEqual(sortStaffIdsForLock([a, c, b, a]), [b, a, c].sort());
  assert.deepEqual(sortStaffIdsForLock([c, a, b]), sortStaffIdsForLock([b, c, a]));
});

test("lock protocol documents DB-authoritative steps", () => {
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /advisory/);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /overlap/);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /fail closed/i);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /cancelled\+done|exclude cancelled/i);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /incomplete peers fail closed/i);
  assert.match(OPS_SCHEDULE_LOCK_PROTOCOL, /dedupe after lock/i);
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

/**
 * NOTE: Concurrent assign vs reschedule races are enforced in Postgres RPCs
 * (projects1_ops_*). These unit tests do not prove DB concurrency — they only
 * verify the client-side lock ordering helper and overlap predicate.
 */
test("documentation: DB concurrency requires live Postgres evidence", () => {
  assert.ok(
    OPS_SCHEDULE_LOCK_PROTOCOL.includes("FOR UPDATE"),
    "protocol must lock order row before staff advisories",
  );
});
