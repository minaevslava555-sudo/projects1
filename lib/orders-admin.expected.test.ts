import assert from "node:assert/strict";
import { test } from "node:test";
import {
  expectedOrCurrent,
  normalizeQuoteEuro,
} from "./orders-admin";

test("expectedOrCurrent preserves explicit null", () => {
  assert.equal(expectedOrCurrent(null, 42), null);
  assert.equal(expectedOrCurrent(undefined, 42), 42);
  assert.equal(expectedOrCurrent(7, 42), 7);
  assert.equal(expectedOrCurrent(null, null), null);
  assert.equal(expectedOrCurrent(undefined, null), null);
});

test("normalizeQuoteEuro vectors match SQL round(,2) contract", () => {
  assert.equal(normalizeQuoteEuro(0.0049), null);
  assert.equal(normalizeQuoteEuro(0.005), 0.01);
  assert.equal(normalizeQuoteEuro(1.005), 1.01);
  assert.equal(normalizeQuoteEuro(999999.995), 1_000_000);
  assert.equal(normalizeQuoteEuro(1_000_000), 1_000_000);
  assert.equal(normalizeQuoteEuro(1_000_000.001), null);
  assert.equal(normalizeQuoteEuro(Number.NaN), null);
  assert.equal(normalizeQuoteEuro(Number.POSITIVE_INFINITY), null);
  assert.equal(normalizeQuoteEuro(0), null);
  assert.equal(normalizeQuoteEuro(-1), null);
});
