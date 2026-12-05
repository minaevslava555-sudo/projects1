-- Minimal synthetic schema bootstrap for isolated Phase D Round 2 verification.
-- Does NOT touch remote TEST/Production.

do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin; exception when duplicate_object then null; end $$;

create extension if not exists pgcrypto with schema public;

create table if not exists public.projects1_orders (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  phone text not null,
  service text not null,
  price_euro numeric(10, 2) not null,
  service_date date,
  preferred_time text,
  details text,
  rooms integer,
  hours integer,
  workers integer,
  massage_minutes integer,
  status text not null default 'new',
  created_at timestamptz not null default now(),
  constraint projects1_orders_service_check check (
    service in ('cleaning', 'repair', 'massage')
  ),
  constraint projects1_orders_price_check check (price_euro > 0),
  constraint projects1_orders_status_check check (
    status in ('new', 'confirmed', 'done', 'cancelled')
  )
);

alter table public.projects1_orders add column if not exists telegram_notified_at timestamptz;
alter table public.projects1_orders add column if not exists confirmed_at timestamptz;
alter table public.projects1_orders add column if not exists quote_euro numeric(10, 2);
alter table public.projects1_orders add column if not exists internal_notes text;
alter table public.projects1_orders add column if not exists assigned_staff_id uuid;
alter table public.projects1_orders add column if not exists order_ref text;
alter table public.projects1_orders add column if not exists street_address text;
alter table public.projects1_orders add column if not exists city text;
alter table public.projects1_orders add column if not exists apartment_floor text;
alter table public.projects1_orders add column if not exists access_instructions text;
alter table public.projects1_orders add column if not exists problem_description text;
alter table public.projects1_orders add column if not exists massage_category text;
alter table public.projects1_orders add column if not exists repair_photo_paths text[];
alter table public.projects1_orders add column if not exists pricing_mode text default 'fixed';
alter table public.projects1_orders add column if not exists pricing_config_id uuid;
alter table public.projects1_orders add column if not exists pricing_version integer;
alter table public.projects1_orders add column if not exists hourly_rate_snapshot numeric(10, 2);
alter table public.projects1_orders add column if not exists pricing_snapshot jsonb;
alter table public.projects1_orders add column if not exists idempotency_key text;
alter table public.projects1_orders add column if not exists request_fingerprint text;
