/**
 * Staff schedule locking protocol (Phase D).
 *
 * Authoritative conflict detection lives in Postgres RPCs
 * (projects1_ops_assign_staff / projects1_ops_reschedule). App-level checks
 * remain UX-only and must not be treated as concurrency protection.
 *
 * Protocol (same order for assign and reschedule):
 * 1. LOCK the target order row FOR UPDATE.
 * 2. Collect staff UUIDs involved (target assignee and/or all assignment rows).
 * 3. Sort UUIDs ascending (text order) and take pg_advisory_xact_lock per id.
 * 4. Revalidate optimistic snapshots (status, schedule, assignment).
 * 5. Resolve duration from order columns/snapshot; if unknown → RAISE (fail closed).
 * 6. Recheck overlapping active (non-cancelled) assignments for each locked staff.
 * 7. Mutate order (+ assignment scheduled_at) and insert audit event atomically.
 *
 * Why concurrent assign + reschedule cannot bypass conflicts:
 * - Both paths lock staff in the same deterministic order → no deadlock swap.
 * - Conflict recheck runs after locks → the waiter sees the winner’s writes.
 * - Order FOR UPDATE serializes two mutations of the same order.
 * - Cancelled orders are excluded from overlap checks.
 */

export function sortStaffIdsForLock(ids: Iterable<string>): string[] {
  return [...new Set([...ids].filter(Boolean))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
}

export const OPS_SCHEDULE_LOCK_PROTOCOL = [
  "1. FOR UPDATE order row",
  "2. Collect staff UUIDs (assign target and/or all assignments)",
  "3. Sort UUIDs ascending; pg_advisory_xact_lock each",
  "4. Revalidate status/schedule/assignment snapshots",
  "5. Resolve duration; unknown → fail closed",
  "6. Recheck overlaps for locked staff (exclude cancelled + self)",
  "7. Mutate + audit in same transaction",
].join("\n");
