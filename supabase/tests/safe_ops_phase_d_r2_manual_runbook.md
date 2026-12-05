# Phase D Round 2 — manual two-psql acceptance (owner)

Run only on an **isolated local** Postgres 17 temp cluster with synthetic data.
Do **not** use the untracked concurrency harness scripts.
Do **not** connect to remote TEST or Production.

PostgreSQL 17 bin: `C:\Program Files\PostgreSQL\17\bin`

## Prerequisites

1. Fresh temp cluster + DB (example names below).
2. **Required bootstrap** creates roles + minimal orders shape.
3. Applied in order: bootstrap → panel (A) → B → D.
4. Two terminals, same DB, `READ COMMITTED` by default

### Bootstrap (PowerShell) — mandatory

Use a **new** temp data directory only. TCP auth is scram (not trust). Local socket/trust is for init tooling only.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$PG = "C:\Program Files\PostgreSQL\17\bin"
$ROOT = "C:\projects1-wt-85h-gallery-motion"
$PgHost = "127.0.0.1"
$PORT = "55432"
$PgUser = "postgres"
$DB = "havenly_phase_d_r2"
$DATA = Join-Path $env:TEMP ("havenly_pg17_r2_" + [guid]::NewGuid().ToString("N").Substring(0, 8))
# Password file MUST stay outside $DATA (initdb requires an empty data directory).
$PWFILE = Join-Path $env:TEMP ("havenly_pw_" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".txt")
New-Item -ItemType Directory -Path $DATA -Force | Out-Null
Set-Content -Path $PWFILE -Value "havenly_local_only" -NoNewline
& "$PG\initdb.exe" -D $DATA -U $PgUser --auth-local=trust --auth-host=scram-sha-256 --pwfile=$PWFILE --locale=C --encoding=UTF8
if ($LASTEXITCODE -ne 0) { throw "initdb failed: $LASTEXITCODE" }
Add-Content -Path (Join-Path $DATA "postgresql.conf") -Value "`nlisten_addresses = '127.0.0.1'`nport = $PORT`n"
Remove-Item -LiteralPath $PWFILE -Force
$env:PGPASSWORD = "havenly_local_only"
Remove-Item Env:PGHOST, Env:PGHOSTADDR, Env:PGPORT, Env:PGDATABASE, Env:PGSERVICE, Env:PGSERVICEFILE -ErrorAction SilentlyContinue
& "$PG\pg_ctl.exe" -D $DATA -o "-p $PORT -h $PgHost" -l (Join-Path $DATA "pg.log") start
if ($LASTEXITCODE -ne 0) { throw "pg_ctl start failed: $LASTEXITCODE" }
# Identity against the default DB before createdb / bootstrap writes:
function Assert-HavenlyIdentity([string]$Got, [string]$Port, [string]$Database, [string]$DataDir) {
  $normGot = $Got.Trim().Replace('\', '/')
  $normExpect = "$Port|$Database|$($DataDir.Replace('\', '/'))"
  if ($normGot -ne $normExpect) {
    throw "identity mismatch: got='$normGot' expect='$normExpect'"
  }
}
$ident = & "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d postgres -v ON_ERROR_STOP=1 -t -A -c "select inet_server_port() || '|' || current_database() || '|' || current_setting('data_directory');"
if ($LASTEXITCODE -ne 0) { throw "identity psql failed: $LASTEXITCODE" }
Assert-HavenlyIdentity -Got $ident -Port $PORT -Database 'postgres' -DataDir $DATA
& "$PG\createdb.exe" -h $PgHost -p $PORT -U $PgUser $DB
if ($LASTEXITCODE -ne 0) { throw "createdb failed: $LASTEXITCODE" }
$identDb = & "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -t -A -c "select inet_server_port() || '|' || current_database() || '|' || current_setting('data_directory');"
if ($LASTEXITCODE -ne 0) { throw "identity db psql failed: $LASTEXITCODE" }
Assert-HavenlyIdentity -Got $identDb -Port $PORT -Database $DB -DataDir $DATA
& "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -f "$ROOT\supabase\tests\safe_ops_phase_d_r2_bootstrap.sql"
if ($LASTEXITCODE -ne 0) { throw "bootstrap failed: $LASTEXITCODE" }
```

### Apply migrations

Re-check **and assert** identity, then apply. Always pass `-h 127.0.0.1 -p <port> -U postgres -d <db>`.

```powershell
$ident = & "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -t -A -c "select inet_server_port() || '|' || current_database() || '|' || current_setting('data_directory');"
if ($LASTEXITCODE -ne 0) { throw "identity psql failed: $LASTEXITCODE" }
Assert-HavenlyIdentity -Got $ident -Port $PORT -Database $DB -DataDir $DATA
foreach ($f in @(
  "$ROOT\supabase\safe_ops_panel_migration.sql",
  "$ROOT\supabase\safe_ops_phase_b_migration.sql",
  "$ROOT\supabase\diagnostics\ops_phase_d_historical_diagnostic.sql",
  "$ROOT\supabase\safe_ops_phase_d_migration.sql",
  "$ROOT\supabase\tests\safe_ops_phase_d_regression.sql",
  "$ROOT\supabase\tests\safe_ops_phase_d_concurrent.sql"
)) {
  & "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -f $f
  if ($LASTEXITCODE -ne 0) { throw "failed: $f exit=$LASTEXITCODE" }
}
```

Do **not** run any blocked `verify.ps1` harness. Manual steps in this runbook are the gate.

## Fixture UUIDs (real lock-key inversion)

Four reproducible UUIDs — two per each of two advisory lock-key pairs
(`k1,k2` = first 16 hex digits). Confirm collisions within a key and
inversion of lock order vs UUID text order.

| Label | UUID | Notes |
|-------|------|-------|
| L1-a | `7fffffff-0000-4000-8000-000000000001` | lock `(0x7fffffff, 0x00004000)` |
| L1-b | `7fffffff-0000-4000-8000-000000000011` | same lock as L1-a (collision) |
| L2-a | `80000000-0000-4000-8000-000000000002` | lock `(0x80000000, 0x00004000)` |
| L2-b | `80000000-0000-4000-8000-000000000012` | same lock as L2-a (collision) |

Verify collision + inversion:

```sql
select * from public.projects1_ops_uuid_lock_keys('7fffffff-0000-4000-8000-000000000001'::uuid);
select * from public.projects1_ops_uuid_lock_keys('7fffffff-0000-4000-8000-000000000011'::uuid);
select * from public.projects1_ops_uuid_lock_keys('80000000-0000-4000-8000-000000000002'::uuid);
select * from public.projects1_ops_uuid_lock_keys('80000000-0000-4000-8000-000000000012'::uuid);
-- Expect: L1-a == L1-b keys; L2-a == L2-b keys;
-- L2 keys sort before L1 despite UUID text L1-* < L2-*.
```

## T-P1.2-RC (two sessions)

Seed overlapping windows first (as postgres):

```sql
insert into public.projects1_staff (id, full_name, role, telegram_user_id, active)
values
  ('7fffffff-0000-4000-8000-000000000001', 'Lock A', 'specialist', '7001', true),
  ('80000000-0000-4000-8000-000000000002', 'Lock B', 'specialist', '7002', true)
on conflict (id) do nothing;

insert into public.projects1_orders (
  id, name, phone, service, price_euro, service_date, preferred_time, hours, status
) values
  ('a0000000-0000-4000-8000-000000000001', 'OA', '+1', 'cleaning', 40, '2026-09-01', '10:00', 2, 'new'),
  ('a0000000-0000-4000-8000-000000000002', 'OB', '+2', 'cleaning', 40, '2026-09-01', '11:00', 2, 'new')
on conflict (id) do nothing;
```

Session A:

```sql
begin;
select public.projects1_ops_assign_staff(
  'a0000000-0000-4000-8000-000000000001'::uuid,
  '7fffffff-0000-4000-8000-000000000001'::uuid,
  'new', null, '9001', 'rc-a-1', null, 'Europe/Lisbon',
  '2026-09-01'::date, '10:00'
);
-- hold without commit
```

Session B (must wait, then conflict after A commits):

```sql
begin;
select public.projects1_ops_assign_staff(
  'a0000000-0000-4000-8000-000000000002'::uuid,
  '7fffffff-0000-4000-8000-000000000001'::uuid,
  'new', null, '9001', 'rc-b-1', null, 'Europe/Lisbon',
  '2026-09-01'::date, '11:00'
);
```

Then in A: `commit;` — B should raise busy/overlap exclusion.

## T-P1.2-RR

```sql
begin isolation level repeatable read;
select public.projects1_ops_transition_status(
  'a0000000-0000-4000-8000-000000000001'::uuid,
  'new', 'confirmed', '9001', 'rr-1'
);
-- expect: unsupported transaction isolation
rollback;
```

## T-MIG-LOCK

Session A:

```sql
begin;
set local lock_timeout = '5s';
lock table public.projects1_orders in share row exclusive mode;
-- hold
```

Session B:

```sql
begin;
set local lock_timeout = '3s';
update public.projects1_orders
set details = 'blocked'
where id = 'a0000000-0000-4000-8000-000000000001'::uuid;
-- expect: lock_not_available / timeout
```

Session A: `rollback;`

## T-P2.4-coll (lock-key inversion, no deadlock)

Session A:

```sql
begin;
select public.projects1_ops_lock_staff_ids(array[
  '7fffffff-0000-4000-8000-000000000001'::uuid,
  '80000000-0000-4000-8000-000000000002'::uuid
]);
-- hold
```

Session B (reverse array order — same sorted keys):

```sql
begin;
select public.projects1_ops_lock_staff_ids(array[
  '80000000-0000-4000-8000-000000000002'::uuid,
  '7fffffff-0000-4000-8000-000000000001'::uuid
]);
-- must not deadlock; waits then proceeds after A ends
```

Session A: `commit;` then Session B: `commit;`

## T-MIG schema rollback (atomic B restore)

Assert identity on the same verified `$PgHost/$PORT/$PgUser/$DB/$DATA`, then run:

```powershell
$ident = & "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -t -A -c "select inet_server_port() || '|' || current_database() || '|' || current_setting('data_directory');"
if ($LASTEXITCODE -ne 0) { throw "identity psql failed: $LASTEXITCODE" }
Assert-HavenlyIdentity -Got $ident -Port $PORT -Database $DB -DataDir $DATA
& "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -f "$ROOT\supabase\safe_ops_phase_d_rollback.sql"
if ($LASTEXITCODE -ne 0) { throw "schema rollback failed: $LASTEXITCODE" }
```

Immediately (no extra B migration):

```sql
select public.projects1_ops_assign_staff(
  'a0000000-0000-4000-8000-000000000001'::uuid,
  '80000000-0000-4000-8000-000000000002'::uuid,
  'new',
  '7fffffff-0000-4000-8000-000000000001'::uuid,
  '9001',
  'post-rb-assign',
  timestamptz '2026-09-01 10:00:00+01'
);

insert into public.projects1_orders (
  name, phone, service, price_euro, service_date, preferred_time, hours
) values ('Book', '+3', 'cleaning', 40, '2026-09-10', '10:00', 2);
-- status omitted — booking insert must succeed under restored grants
```

## Migration correctness scenarios

These scenarios exercise the **real** `supabase/safe_ops_phase_d_migration.sql`
file. Do **not** replace them with inline copies of migration predicates.
Do **not** run blocked `verify.ps1` or other backup harness scripts.

Prerequisites: variables `$PG`, `$ROOT`, `$PgHost`, `$PORT`, `$PgUser`, `$DB`, `$DATA`, `$env:PGPASSWORD` from bootstrap.
`Assert-HavenlyIdentity` is defined **once** in Bootstrap above — do not redefine it.
Strip ambient `PGHOST` / `PGSERVICE` / etc. before each client.

Helper (explicit host/port/user/db — no `Invoke-Expression`):

```powershell
function Assert-HavenlyDbReady {
  $ident = & "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -t -A -c "select inet_server_port() || '|' || current_database() || '|' || current_setting('data_directory');"
  if ($LASTEXITCODE -ne 0) { throw "identity psql failed: $LASTEXITCODE" }
  Assert-HavenlyIdentity -Got $ident -Port $PORT -Database $DB -DataDir $DATA
}
function Invoke-HavenlyPsqlFile([string]$Rel) {
  # Mandatory: identity via Assert-HavenlyIdentity before any -f (do not skip).
  $ident = & "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -t -A -c "select inet_server_port() || '|' || current_database() || '|' || current_setting('data_directory');"
  if ($LASTEXITCODE -ne 0) { throw "identity psql failed: $LASTEXITCODE" }
  Assert-HavenlyIdentity -Got $ident -Port $PORT -Database $DB -DataDir $DATA
  & "$PG\psql.exe" -h $PgHost -p $PORT -U $PgUser -d $DB -v ON_ERROR_STOP=1 -f (Join-Path $ROOT $Rel)
  if ($LASTEXITCODE -ne 0) { throw "psql failed: $Rel exit=$LASTEXITCODE" }
}
function Invoke-HavenlyFingerprint {
  Invoke-HavenlyPsqlFile "supabase\tests\safe_ops_phase_d_r2_scenario_fingerprint.sql"
}
```

### S0 — Correct D → D

1. `Assert-HavenlyDbReady` then fingerprint → `FP0`.
2. `Invoke-HavenlyPsqlFile "supabase\safe_ops_phase_d_migration.sql"` (success).
3. Fingerprint → equal `FP0` for archive/busy.

### S1 — Inherited table/column grants

1. `Invoke-HavenlyPsqlFile "supabase\tests\safe_ops_phase_d_r2_scenario_01_inherited_grants_setup.sql"`
2. Fingerprint → `FP1`
3. Apply D → fail (`phase_d ACL abort`)
4. Fingerprint = `FP1`; revoke parent (see setup comments)

### S2 — Inherited TRIGGER

1. Setup `…_scenario_02_inherited_trigger_setup.sql`
2. Fingerprint → `FP2`; apply D → fail (TRIGGER); fingerprint = `FP2`

### S11 — Inherited MAINTAIN (PG17)

1. Setup `…_scenario_11_inherited_maintain_setup.sql` (on a clone, not the primary restored DB)
2. Full-row orders fingerprint → `FP11` (aggregate md5 only; no PII dump)
3. Apply real `safe_ops_phase_d_migration.sql` → fail (`…/MAINTAIN on projects1_orders`)
4. Fingerprint = `FP11`; revoke parent (see setup comments)
5. Defect control: migration lacking MAINTAIN revoke+gate on a remote-ACL clone leaves effective MAINTAIN=t after apply — must not be treated as PASS

### S12 — Inherited Phase A forbidden ACL (staff / settings / settings_events)

1. On a **clone**: `CREATE EXTENSION IF NOT EXISTS btree_gist;` first
2. Snapshot fingerprints: orders full-row, schema (busy/regclass), ACL probes, D-object presence
3. Setup `…_scenario_12_inherited_phase_a_acl_setup.sql`
4. Apply real `safe_ops_phase_d_migration.sql` → fail (TRUNCATE/MAINTAIN on Phase A table, or UPDATE on events)
5. Fingerprints equal pre-apply; cleanup parent grants

### Remote TEST D — preflight limitation (pg_default_acl)

The current remote metadata packet did **not** include `pg_default_acl` rows.
Schema-level `ALTER DEFAULT PRIVILEGES IN SCHEMA public … REVOKE` in Phase D does **not**
cancel global (database-wide) default privileges for other roles / Supabase platform defaults.
Before remote TEST D: capture `pg_default_acl` for relevant grantors and document gaps.
Do **not** alter global Supabase ACL from this migration.

### S3 — Wrong busy range

1. Setup `…_scenario_03_wrong_busy_range_setup.sql` → fingerprint `FP3`
2. Apply D → fail (`mismatched busy invariant`); fingerprint = `FP3`
3. Restore via `…_scenario_03_restore.sql` when done

### S4 — Extra busy

1. Setup `…_scenario_04_extra_busy_setup.sql` → `FP4`
2. Apply D → fail (`extra or mismatched busy`); fingerprint = `FP4`

### S5 — Missing busy table (marker remains)

1. Setup `…_scenario_05_missing_busy_setup.sql`
2. Apply D → fail (`baseline marker present but … busy missing`)
3. Marker remains; no new baseline. Coordinated redeploy required afterward.

### S5b — Missing busy **row** (table present)

1. Setup `…_scenario_07_missing_busy_row_setup.sql` → `FP5b`
2. Apply D → fail (`incomplete or mismatched busy invariant`); fingerprint = `FP5b`

### S6 — Concurrent busy lock (interactive Session A)

**Terminal A — interactive psql** (transaction must stay open):

```powershell
& "$PG\psql.exe" -h 127.0.0.1 -p $PORT -U postgres -d $DB
```

```sql
begin;
set local lock_timeout = '15s';
lock table public.projects1_ops_staff_busy in share row exclusive mode;
select pg_backend_pid(), now();
-- leave the transaction open; do not commit/rollback yet
```

**Terminal B** (while A holds the lock):

```powershell
Assert-HavenlyDbReady
Invoke-HavenlyFingerprint   # FP6 before
Invoke-HavenlyPsqlFile "supabase\safe_ops_phase_d_migration.sql"
# Expect lock_timeout / abort; no partial commit
Invoke-HavenlyFingerprint   # must equal FP6
```

Then in Terminal A: `rollback;`

### S7 — Inherited EXECUTE on `projects1_activate_ops_settings`

Use **separate** A+B-only DB copies (do not reuse after a failed D).

| Case | Setup | Expect on D apply |
|------|-------|-------------------|
| S7a | `…_scenario_08_inherited_rpc_execute_setup.sql` | `browser role anon EXECUTE on admin RPC projects1_activate_ops_settings` |
| S7b | `…_scenario_08_authenticated_inherited_rpc_execute_setup.sql` | `browser role authenticated EXECUTE on admin RPC projects1_activate_ops_settings` |

For each: fingerprint → setup → fingerprint → apply D (abort) → fingerprint unchanged; cleanup revokes in setup comments.
Positive control: clean A+B without parent grants → D succeeds; `service_role` keeps EXECUTE on `projects1_activate_ops_settings`.

### S8 — Historical schedule / TZ before first D (independent cases)

Each case needs its own fresh A+B-only DB so the first abort cannot mask the others.

| Case | Setup | Expect on D apply |
|------|-------|-------------------|
| S8a | `…_scenario_09a_later_civil_only_setup.sql` | `stale abs after civil-only` |
| S8b | `…_scenario_09b_wrong_tz_civil_match_setup.sql` | abs ≠ Europe/Lisbon civil / unproven |
| S8c | `…_scenario_09c_tied_created_at_setup.sql` | `ambiguous schedule event order (tied created_at)` |
| S8d | `…_scenario_09d_abs_vs_civil_mismatch_setup.sql` | `absolute scheduledAt contradicts current Europe/Lisbon civil` |
| S8e | `…_scenario_09e_abs_civil_consistent_setup.sql` | D **succeeds** (positive control) |

After each abort: no busy invented for the ambiguous order; no automatic assignment mutation.

### S9 — Data Rollback (real archive from D)

See `…_scenario_10_data_rollback_prep.sql`.

Success: archive from real D; mutate assignments; copy rollback.sql with `v_perform_data_rollback := true`; run under a **different** `SET TIME ZONE` than the D apply; expect restored `scheduled_at`/`created_at`/`notes` via timestamptz compare.

Refuse: insert post-baseline event → data rollback abort; fingerprint unchanged.

Multi-lead: archive must contain ≥2 assignment rows; restore both roles/notes.

### Immutability rule on refuse

Fingerprints taken **immediately before** `safe_ops_phase_d_migration.sql` must match **immediately after** a failed apply for data/schema objects written inside that migration transaction.

## Cleanup

Stop only this isolated cluster. Keep the temp data directory for later analysis — do **not** recursively delete `$DATA` at this stage.

```powershell
& "$PG\pg_ctl.exe" -D $DATA stop -m fast
& "$PG\pg_ctl.exe" -D $DATA status   # expect exit code 3
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
```

Do **not** wildcard-delete or recursively remove `havenly_pg17_*` directories.
