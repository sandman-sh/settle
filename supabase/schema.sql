-- settle shared payment rooms
-- Run this once in Supabase SQL Editor.
-- The application server uses SUPABASE_SERVICE_ROLE_KEY for these writes.
-- Never expose that key as a VITE_ variable.

create table if not exists public.payment_rooms (
  room_id uuid primary key,
  contract_address text not null,
  escrow_id text not null,
  beneficiary_flare text not null,
  beneficiary_xrpl text not null,
  destination text not null,
  amount text not null,
  xrp_drops text not null,
  memo text not null check (memo ~ '^[A-Fa-f0-9]{64}$'),
  deadline bigint not null,
  status text not null default 'funded' check (status in ('funded', 'payment-submitted', 'proof-ready', 'released')),
  transaction_id text,
  proof jsonb,
  flare_transaction_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists payment_rooms_status_idx on public.payment_rooms (status);
create index if not exists payment_rooms_escrow_idx on public.payment_rooms (contract_address, escrow_id);

alter table public.payment_rooms enable row level security;

-- No anon/authenticated policies are granted. All room reads and writes go
-- through the API server, which must use the server-only service-role key.
revoke all on table public.payment_rooms from anon, authenticated;
grant all on table public.payment_rooms to service_role;

create table if not exists public.proof_jobs (
  job_id uuid primary key,
  transaction_id text not null check (transaction_id ~ '^[A-Fa-f0-9]{64}$'),
  status text not null check (status in ('running', 'complete', 'error')),
  stage text not null,
  progress integer not null default 0 check (progress between 0 and 100),
  proof jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists proof_jobs_status_idx on public.proof_jobs (status);

alter table public.proof_jobs enable row level security;
revoke all on table public.proof_jobs from anon, authenticated;
grant all on table public.proof_jobs to service_role;
