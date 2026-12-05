/**
 * Staff schedule locking protocol (Phase D Round 2).
 *
 * Authoritative conflict detection + advisory locks live in Postgres RPCs
 * (projects1_ops_assign_staff / projects1_ops_reschedule). App-level checks
 * remain UX-only and must not be treated as concurrency protection.
 *
 * SQL is the single source of truth for lock key derivation and order:
 *   projects1_ops_uuid_lock_keys(uuid) → (k1 int, k2 int) from UUID hex
 *   dedupe by (k1,k2), then pg_advisory_xact_lock ordered by k1, k2
 *   (NOT by UUID text order — UUID sort can invert relative to signed keys)
 *
 * Protocol:
 * 1. Require READ COMMITTED (else RAISE).
 * 2. FOR UPDATE order row.
 * 3. Final dedupe reconcile vs stored event payload identity fields.
 * 4. Collect staff UUIDs (target + current assignments); lock by (k1,k2).
 * 5. Revalidate expected* with IS DISTINCT FROM (null-safe).
 * 6. Resolve abs window (reassign keeps prior scheduled_at).
 * 7. Overlap via busy/assignments abs; sync projects1_ops_staff_busy; EXCLUDE.
 */

/** Reproducible fixtures: UUID lex order opposite to signed (k1,k2) order. */
export const OPS_LOCK_INVERSION_FIXTURES = {
  /** UUID order: A < B ; key order: B < A */
  a: "7fffffff-0000-4000-8000-000000000001",
  b: "80000000-0000-4000-8000-000000000002",
} as const;

/** Mirror of SQL projects1_ops_uuid_lock_keys for documentation/tests only. */
export function uuidLockKeys(id: string): { k1: number; k2: number } {
  const hex = id.replace(/-/g, "");
  const k1 = Number.parseInt(hex.slice(0, 8), 16) | 0;
  const k2 = Number.parseInt(hex.slice(8, 16), 16) | 0;
  return { k1, k2 };
}

/** Dedup + sort by actual lock keys (documentation mirror of SQL). */
export function sortStaffIdsForLock(ids: Iterable<string>): string[] {
  const unique = [...new Set([...ids].filter(Boolean))];
  const best = new Map<string, string>();
  for (const id of unique) {
    const { k1, k2 } = uuidLockKeys(id);
    const key = `${k1}:${k2}`;
    if (!best.has(key)) best.set(key, id);
  }
  return [...best.values()].sort((a, b) => {
    const ka = uuidLockKeys(a);
    const kb = uuidLockKeys(b);
    if (ka.k1 !== kb.k1) return ka.k1 < kb.k1 ? -1 : 1;
    if (ka.k2 !== kb.k2) return ka.k2 < kb.k2 ? -1 : 1;
    return 0;
  });
}

export const OPS_SCHEDULE_LOCK_PROTOCOL = [
  "1. Require READ COMMITTED",
  "2. FOR UPDATE order row",
  "3. Dedupe reconcile vs stored payload identity (fail-closed)",
  "4. Collect staff UUIDs; advisory lock by (k1,k2) ascending",
  "5. Revalidate expected* IS DISTINCT FROM",
  "6. Abs window (reassign keeps scheduled_at); duration fail-closed",
  "7. Overlap + sync busy EXCLUDE; mutate + audit",
].join("\n");
