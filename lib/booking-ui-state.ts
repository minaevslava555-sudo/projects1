import { readBookingAttempt } from "@/lib/booking-attempt";

let bookingUiActive = false;
const listeners = new Set<() => void>();

export function subscribeBookingUiState(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

export function setBookingUiActive(active: boolean): void {
  if (bookingUiActive === active) return;
  bookingUiActive = active;
  for (const listener of listeners) listener();
}

export function hasUnfinishedBooking(): boolean {
  if (bookingUiActive) return true;
  try {
    return readBookingAttempt() != null;
  } catch {
    return false;
  }
}

export function resetBookingUiStateForTests(): void {
  bookingUiActive = false;
}
