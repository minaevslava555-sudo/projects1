import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasUnfinishedBooking,
  resetBookingUiStateForTests,
  setBookingUiActive,
} from "./booking-ui-state";

test("open booking overlay counts as unfinished", () => {
  resetBookingUiStateForTests();
  assert.equal(hasUnfinishedBooking(), false);
  setBookingUiActive(true);
  assert.equal(hasUnfinishedBooking(), true);
  setBookingUiActive(false);
  assert.equal(hasUnfinishedBooking(), false);
  resetBookingUiStateForTests();
});
