export type SlideLoadState = "pending" | "ready" | "failed";

export function createInitialSlideStates(total: number): SlideLoadState[] {
  return Array.from({ length: total }, (_, index) =>
    index === 0 ? "ready" : "pending",
  );
}

export function countReady(states: readonly SlideLoadState[]): number {
  return states.reduce((acc, state) => (state === "ready" ? acc + 1 : acc), 0);
}

export function firstReadyIndex(states: readonly SlideLoadState[]): number {
  return states.findIndex((state) => state === "ready");
}

/**
 * Returns the next rotatable slide index in strict ring order, skipping failed
 * and pending items. Returns null when zero/one slide is ready.
 */
export function nextReadyIndex(
  states: readonly SlideLoadState[],
  fromIndex: number,
): number | null {
  if (states.length === 0) return null;
  if (countReady(states) <= 1) return null;

  for (let step = 1; step <= states.length; step += 1) {
    const index = (fromIndex + step) % states.length;
    if (states[index] === "ready") return index;
  }
  return null;
}

export function withSlideState(
  states: readonly SlideLoadState[],
  index: number,
  nextState: SlideLoadState,
): SlideLoadState[] {
  if (index < 0 || index >= states.length) return [...states];
  if (states[index] === nextState) return [...states];
  const next = [...states];
  next[index] = nextState;
  return next;
}

/**
 * Tiny handle registry to guarantee interval/timeout cleanup on effect restart
 * and component unmount.
 */
export function createTimerRegistry(
  clearIntervalFn: (id: number) => void,
  clearTimeoutFn: (id: number) => void,
) {
  let intervalId: number | null = null;
  let timeoutId: number | null = null;
  return {
    setInterval(id: number) {
      if (intervalId != null) clearIntervalFn(intervalId);
      intervalId = id;
    },
    clearInterval() {
      if (intervalId != null) {
        clearIntervalFn(intervalId);
        intervalId = null;
      }
    },
    setTimeout(id: number) {
      if (timeoutId != null) clearTimeoutFn(timeoutId);
      timeoutId = id;
    },
    clearTimeout() {
      if (timeoutId != null) {
        clearTimeoutFn(timeoutId);
        timeoutId = null;
      }
    },
    clearAll() {
      if (intervalId != null) {
        clearIntervalFn(intervalId);
        intervalId = null;
      }
      if (timeoutId != null) {
        clearTimeoutFn(timeoutId);
        timeoutId = null;
      }
    },
  };
}
