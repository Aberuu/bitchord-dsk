-- Encrypted linked external service sessions (accessible strictly via service_role Edge Functions).

create table if not exists public.user_linked_services (
  user_id uuid not null references auth.users (id) on delete cascade,
  provider text not null check (provider in ('youtube')),
  ciphertext_b64 text not null,
  iv_b64 text not null,
  key_version smallint not null default 1,
  channel_id text,
  account_label text,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

alter table public.user_linked_services enable row level security;

revoke all on table public.user_linked_services from anon, authenticated;
