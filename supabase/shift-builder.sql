begin;
create table if not exists public.idriver_shift_builder (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  service_date date,
  details jsonb not null check (jsonb_typeof(details) = 'object' and octet_length(details::text) <= 150000)
);
alter table public.idriver_shift_builder alter column service_date drop not null;
alter table public.idriver_shift_builder add column if not exists created_at timestamptz not null default now();
create index if not exists idriver_shift_builder_owner_created on public.idriver_shift_builder(user_id, created_at desc, id desc);
alter table public.idriver_shift_builder enable row level security;
revoke all on public.idriver_shift_builder from public, anon, authenticated;
revoke insert(service_date) on public.idriver_shift_builder from authenticated;
grant select, delete, insert(details), update(details) on public.idriver_shift_builder to authenticated;
drop policy if exists shift_builder_read on public.idriver_shift_builder;
create policy shift_builder_read on public.idriver_shift_builder for select to authenticated using (
  user_id = (select auth.uid()) and (select public.idriver_can('builder.view', true, false))
  and (select public.idriver_can('builder.saved', true, false)));
drop policy if exists shift_builder_insert on public.idriver_shift_builder;
create policy shift_builder_insert on public.idriver_shift_builder for insert to authenticated with check (
  user_id = (select auth.uid()) and (select public.idriver_can('builder.view', true, false))
  and (select public.idriver_can('builder.create', true, false)));
drop policy if exists shift_builder_edit on public.idriver_shift_builder;
create policy shift_builder_edit on public.idriver_shift_builder for update to authenticated using (
  user_id = (select auth.uid()) and (select public.idriver_can('builder.view', true, false))
  and (select public.idriver_can('builder.saved', true, false))
  and (select public.idriver_can('builder.create', true, false))
  and (select public.idriver_can('builder.edit', true, false)));
drop policy if exists shift_builder_delete on public.idriver_shift_builder;
create policy shift_builder_delete on public.idriver_shift_builder for delete to authenticated using (
  user_id = (select auth.uid()) and (select public.idriver_can('builder.view', true, false))
  and (select public.idriver_can('builder.saved', true, false))
  and (select public.idriver_can('builder.delete', true, false)));
notify pgrst, 'reload schema';
commit;
