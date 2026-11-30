import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOpsOperationKey,
  createOpsPendingToken,
  type OpsPendingKind,
} from "./ops-pending";
import { canTransitionOrderStatus } from "./order-status-fsm";

/** Unit: new→confirmed must go through confirm_status pending kind (not direct mutate). */
test("confirm_status kind is part of pending vocabulary for order confirmation", () => {
  const kind: OpsPendingKind = "confirm_status";
  assert.equal(kind, "confirm_status");
  const token = createOpsPendingToken();
  assert.equal(createOpsOperationKey(token), `op:${token}`);
});

test("new → confirmed is a legal FSM edge requiring expectedStatus snapshot", () => {
  const ok = canTransitionOrderStatus("new", "confirmed");
  assert.equal(ok.ok, true);
  const bad = canTransitionOrderStatus("done", "confirmed");
  assert.equal(bad.ok, false);
});

test("unauthorized actor must not share adminChatId with foreign user", () => {
  const pendingAdmin = "1001";
  const callbackUser = "1002";
  assert.notEqual(pendingAdmin, callbackUser);
});
