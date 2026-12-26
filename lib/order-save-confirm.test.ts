import assert from "node:assert/strict";
import { test } from "node:test";
import { isConfirmedOrderSaveResponse } from "./order-save-confirm";

test("confirmed save requires boolean ok true and string ids", () => {
  assert.equal(
    isConfirmedOrderSaveResponse({
      ok: true,
      id: "order-1",
      orderRef: "HV-ABC234",
    }),
    true,
  );
  assert.equal(
    isConfirmedOrderSaveResponse({
      ok: "false",
      id: "mock",
      orderRef: "HV-ABC234",
    }),
    false,
  );
  assert.equal(
    isConfirmedOrderSaveResponse({
      ok: "true",
      id: "mock",
      orderRef: "HV-ABC234",
    }),
    false,
  );
  assert.equal(
    isConfirmedOrderSaveResponse({
      ok: 1,
      id: "mock",
      orderRef: "HV-ABC234",
    }),
    false,
  );
  assert.equal(
    isConfirmedOrderSaveResponse({
      ok: true,
      id: 12,
      orderRef: "HV-ABC234",
    }),
    false,
  );
  assert.equal(isConfirmedOrderSaveResponse({ ok: true, id: "x" }), false);
});
