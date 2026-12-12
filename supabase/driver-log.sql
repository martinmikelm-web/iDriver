begin;

create table if not exists public.idriver_driver_log (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  event_date date not null,
  event_time time without time zone not null,
  kind text not null check (kind in ('emergency', 'information', 'incident', 'success')),
  description text not null check (char_length(btrim(description)) between 1 and 2000)
);

create index if not exists idriver_driver_log_owner_order
  on public.idriver_driver_log (owner_id, event_date desc, event_time desc, id desc);

alter table public.idriver_driver_log enable row level security;
revoke all on public.idriver_driver_log from public, anon, authenticated;
grant select, delete on public.idriver_driver_log to authenticated;
grant insert (event_date, event_time, kind, description),
      update (event_date, event_time, kind, description)
  on public.idriver_driver_log to authenticated;

drop policy if exists driver_log_own_entries_read on public.idriver_driver_log;
create policy driver_log_own_entries_read on public.idriver_driver_log
  for select to authenticated using (owner_id = (select auth.uid()));

drop policy if exists driver_log_own_entries_insert on public.idriver_driver_log;
create policy driver_log_own_entries_insert on public.idriver_driver_log
  for insert to authenticated with check (owner_id = (select auth.uid()));

drop policy if exists driver_log_own_entries_update on public.idriver_driver_log;
create policy driver_log_own_entries_update on public.idriver_driver_log
  for update to authenticated using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists driver_log_own_entries_delete on public.idriver_driver_log;
create policy driver_log_own_entries_delete on public.idriver_driver_log
  for delete to authenticated using (owner_id = (select auth.uid()));

commit;
