-- BitChord Account profiles and cross-device cloud sync schema.

create table if not exists public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  username text not null check (char_length(username) between 3 and 24 and username ~ '^[a-zA-Z0-9._-]+$'),
  username_lower text generated always as (lower(username)) stored not null unique,
  display_name text not null default '',
  avatar_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.user_cloud_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  settings_json jsonb not null default '{}'::jsonb,
  taste_json jsonb not null default '{}'::jsonb,
  settings_updated_at timestamptz not null default now(),
  taste_updated_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.user_custom_albums (
  user_id uuid not null references auth.users (id) on delete cascade,
  id text not null,
  title text not null,
  artist text not null default '',
  year text not null default '',
  description text not null default '',
  cover_data_url text,
  tracks_json jsonb not null default '[]'::jsonb,
  created_at_ms bigint not null,
  updated_at_ms bigint not null,
  deleted_at_ms bigint,
  primary key (user_id, id)
);

create index if not exists user_custom_albums_user_updated_idx
  on public.user_custom_albums (user_id, updated_at_ms desc);

create table if not exists public.user_listening_stats (
  user_id uuid not null references auth.users (id) on delete cascade,
  device_id text not null,
  device_name text not null default 'BitChord Desktop',
  backup_json jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, device_id)
);

alter table public.profiles enable row level security;
alter table public.user_cloud_state enable row level security;
alter table public.user_custom_albums enable row level security;
alter table public.user_listening_stats enable row level security;

revoke all on table public.profiles from anon;
revoke all on table public.user_cloud_state from anon;
revoke all on table public.user_custom_albums from anon;
revoke all on table public.user_listening_stats from anon;

grant select, insert, update on table public.profiles to authenticated;
grant select, insert, update, delete on table public.user_cloud_state to authenticated;
grant select, insert, update, delete on table public.user_custom_albums to authenticated;
grant select, insert, update, delete on table public.user_listening_stats to authenticated;

create policy "profiles_select_own"
  on public.profiles for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "profiles_insert_own"
  on public.profiles for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "profiles_update_own"
  on public.profiles for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "cloud_state_select_own"
  on public.user_cloud_state for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "cloud_state_insert_own"
  on public.user_cloud_state for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "cloud_state_update_own"
  on public.user_cloud_state for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "cloud_state_delete_own"
  on public.user_cloud_state for delete
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "custom_albums_select_own"
  on public.user_custom_albums for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "custom_albums_insert_own"
  on public.user_custom_albums for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "custom_albums_update_own"
  on public.user_custom_albums for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "custom_albums_delete_own"
  on public.user_custom_albums for delete
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "listening_stats_select_own"
  on public.user_listening_stats for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "listening_stats_insert_own"
  on public.user_listening_stats for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "listening_stats_update_own"
  on public.user_listening_stats for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "listening_stats_delete_own"
  on public.user_listening_stats for delete
  to authenticated
  using ((select auth.uid()) = user_id);
