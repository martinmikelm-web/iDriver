begin;
create table if not exists public.idriver_shifts (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  service_date date not null,
  status text not null check (status in ('work','off','leave','reserve')),
  segments jsonb not null default '[]'::jsonb check (
    case when jsonb_typeof(segments) = 'array' then jsonb_array_length(segments) <= 60 else false end),
  split_shift boolean not null default false,
  note text not null default '' check (char_length(note) <= 600),
  revision uuid not null default gen_random_uuid(),
  primary key (user_id, service_date)
);
alter table public.idriver_shifts add column if not exists split_shift boolean not null default false;
alter table public.idriver_shifts add column if not exists premium_minutes jsonb not null default '{}'::jsonb
  check (jsonb_typeof(premium_minutes) = 'object');
alter table public.idriver_shifts enable row level security;
revoke all on public.idriver_shifts from public, anon, authenticated;
grant select, delete on public.idriver_shifts to authenticated;
grant insert (service_date, status, segments, note, split_shift, premium_minutes), update (status, segments, note, split_shift, premium_minutes)
  on public.idriver_shifts to authenticated;

drop policy if exists shift_read on public.idriver_shifts;
create policy shift_read on public.idriver_shifts for select to authenticated using (
  user_id = (select auth.uid()) and (select public.idriver_can('shifts.view', true, false)));
drop policy if exists shift_add on public.idriver_shifts;
create policy shift_add on public.idriver_shifts for insert to authenticated with check (
  user_id = (select auth.uid()) and (select public.idriver_can('shifts.view', true, false))
  and (select public.idriver_can('shifts.edit', true, false)));
drop policy if exists shift_update on public.idriver_shifts;
create policy shift_update on public.idriver_shifts for update to authenticated using (
  user_id = (select auth.uid()) and (select public.idriver_can('shifts.view', true, false))
  and (select public.idriver_can('shifts.edit', true, false)));
drop policy if exists shift_remove on public.idriver_shifts;
create policy shift_remove on public.idriver_shifts for delete to authenticated using (
  user_id = (select auth.uid()) and (select public.idriver_can('shifts.view', true, false))
  and (select public.idriver_can('shifts.delete', true, false)));

create or replace function public.idriver_shift_revision()
returns trigger language plpgsql set search_path = '' as $$
begin
  if auth.uid() is not null and not public.idriver_can('shifts.pay', true, false) then
    if (tg_op = 'INSERT' and new.premium_minutes <> '{}'::jsonb)
        or (tg_op = 'UPDATE' and new.premium_minutes is distinct from old.premium_minutes) then
      raise insufficient_privilege;
    end if;
  end if;
  new.revision := gen_random_uuid();
  return new;
end;
$$;
drop trigger if exists shift_revision on public.idriver_shifts;
create trigger shift_revision before insert or update on public.idriver_shifts
  for each row execute function public.idriver_shift_revision();
notify pgrst, 'reload schema';
commit;
