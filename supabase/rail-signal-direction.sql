begin;

alter table public.idriver_rail_markers
  add column if not exists signal_bearing smallint;

alter table public.idriver_rail_markers
  drop constraint if exists idriver_rail_signal_bearing_check;

alter table public.idriver_rail_markers
  add constraint idriver_rail_signal_bearing_check
  check (signal_bearing is null or (kind = 'signal' and signal_bearing between 0 and 359));

grant insert (signal_bearing) on public.idriver_rail_markers to authenticated;

drop policy if exists idriver_rail_insert on public.idriver_rail_markers;
create policy idriver_rail_insert on public.idriver_rail_markers
  for insert to authenticated
  with check (
    created_by = (select auth.uid())
    and (kind <> 'signal' or signal_bearing is not null)
    and (select auth.jwt()) -> 'app_metadata' ->> 'idriver_role' in ('public', 'employee')
  );

notify pgrst, 'reload schema';

commit;
