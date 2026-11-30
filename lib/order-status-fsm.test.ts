import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertOrderMutableForOps,
  canTransitionOrderStatus,
  formatStatusTransitionMatrix,
  ORDER_STATUS_TRANSITIONS,
} from "./order-status-fsm";

test("allowed transitions match matrix", () => {
  assert.deepEqual([...ORDER_STATUS_TRANSITIONS.new], ["confirmed", "cancelled"]);
  assert.deepEqual([...ORDER_STATUS_TRANSITIONS.confirmed], ["done", "cancelled"]);
  assert.deepEqual([...ORDER_STATUS_TRANSITIONS.done], []);
  assert.deepEqual([...ORDER_STATUS_TRANSITIONS.cancelled], []);
});

test("idempotent same-status confirm/cancel", () => {
  const confirmed = canTransitionOrderStatus("confirmed", "confirmed");
  assert.equal(confirmed.ok, true);
  if (confirmed.ok) assert.equal(confirmed.kind, "idempotent");
  const cancelled = canTransitionOrderStatus("cancelled", "cancelled");
  assert.equal(cancelled.ok, true);
  if (cancelled.ok) assert.equal(cancelled.kind, "idempotent");
});

test("forbidden transitions rejected", () => {
  assert.equal(canTransitionOrderStatus("cancelled", "confirmed").ok, false);
  assert.equal(canTransitionOrderStatus("cancelled", "done").ok, false);
  assert.equal(canTransitionOrderStatus("done", "confirmed").ok, false);
  assert.equal(canTransitionOrderStatus("new", "done").ok, false);
  assert.equal(canTransitionOrderStatus("done", "cancelled").ok, false);
});

test("assertOrderMutableForOps blocks cancelled and done", () => {
  assert.doesNotThrow(() => assertOrderMutableForOps("new"));
  assert.doesNotThrow(() => assertOrderMutableForOps("confirmed"));
  assert.throws(() => assertOrderMutableForOps("cancelled"), /Отменённый/);
  assert.throws(() => assertOrderMutableForOps("done"), /Завершённый/);
});

test("formatStatusTransitionMatrix documents edges", () => {
  const text = formatStatusTransitionMatrix();
  assert.match(text, /new → confirmed/);
  assert.match(text, /cancelled → cancelled\(idempotent only\)/);
});
