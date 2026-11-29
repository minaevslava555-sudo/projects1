import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createInitialSlideStates,
  createTimerRegistry,
  firstReadyIndex,
  nextReadyIndex,
  withSlideState,
} from "@/lib/hero-slideshow";

test("hero slideshow: second frame failed -> rotation skips it", () => {
  let states = createInitialSlideStates(4);
  states = withSlideState(states, 1, "failed");
  states = withSlideState(states, 2, "ready");
  states = withSlideState(states, 3, "ready");
  assert.equal(nextReadyIndex(states, 0), 2);
});

test("hero slideshow: multiple failed frames preserve order of remaining", () => {
  let states = createInitialSlideStates(4);
  states = withSlideState(states, 1, "failed");
  states = withSlideState(states, 2, "failed");
  states = withSlideState(states, 3, "ready");
  assert.equal(nextReadyIndex(states, 0), 3);
  assert.equal(nextReadyIndex(states, 3), 0);
});

test("hero slideshow: first frame failed -> first ready frame is used", () => {
  let states = createInitialSlideStates(4);
  states = withSlideState(states, 0, "failed");
  states = withSlideState(states, 1, "ready");
  states = withSlideState(states, 2, "ready");
  states = withSlideState(states, 3, "ready");
  assert.equal(firstReadyIndex(states), 1);
  assert.equal(nextReadyIndex(states, 1), 2);
});

test("hero slideshow: only one frame ready -> rotation stays static", () => {
  let states = createInitialSlideStates(4);
  states = withSlideState(states, 0, "failed");
  states = withSlideState(states, 1, "ready");
  states = withSlideState(states, 2, "failed");
  states = withSlideState(states, 3, "failed");
  assert.equal(nextReadyIndex(states, 1), null);
});

test("hero slideshow: all frames failed -> safe fallback mode", () => {
  let states = createInitialSlideStates(4);
  states = withSlideState(states, 0, "failed");
  states = withSlideState(states, 1, "failed");
  states = withSlideState(states, 2, "failed");
  states = withSlideState(states, 3, "failed");
  assert.equal(firstReadyIndex(states), -1);
  assert.equal(nextReadyIndex(states, 0), null);
});

test("hero slideshow: timer registry clears timeout/interval on unmount and reset", () => {
  const clearedIntervals: number[] = [];
  const clearedTimeouts: number[] = [];
  const timers = createTimerRegistry(
    (id) => clearedIntervals.push(id),
    (id) => clearedTimeouts.push(id),
  );

  timers.setInterval(101);
  timers.setInterval(102); // should clear 101
  timers.setTimeout(201);
  timers.setTimeout(202); // should clear 201
  timers.clearAll(); // should clear 102 + 202

  assert.deepEqual(clearedIntervals, [101, 102]);
  assert.deepEqual(clearedTimeouts, [201, 202]);
});
