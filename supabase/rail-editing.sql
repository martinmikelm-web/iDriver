begin;

alter table public.idriver_rail_markers
  add column if not exists signal_bearing smallint,
  add column if not exists speed_path jsonb,
  add column if not exists osm_id bigint;

alter table public.idriver_rail_markers
  drop constraint if exists idriver_rail_signal_bearing_check,
  drop constraint if exists idriver_rail_markers_switch_code_check,
  drop constraint if exists idriver_rail_speed_path_check,
  drop constraint if exists idriver_rail_osm_id_check;

update public.idriver_rail_markers set switch_code = 'DOV' where switch_code in ('ROV', 'EOV');

alter table public.idriver_rail_markers
  add constraint idriver_rail_markers_switch_code_check check (switch_code in ('DOV', 'U', 'Z', 'V')),
  add constraint idriver_rail_signal_bearing_check check (
    signal_bearing is null or (kind = 'signal' and signal_bearing between 0 and 359)
  ),
  add constraint idriver_rail_speed_path_check check (
    speed_path is null or (
      kind = 'speed' and case when jsonb_typeof(speed_path) = 'array'
        then jsonb_array_length(speed_path) between 2 and 2000
          and not jsonb_path_exists(speed_path,
            'strict $[*] ? (@.type() != "array" || @.size() != 2 || @[0].type() != "number" ||
              @[1].type() != "number" || @[0] < 49.9 || @[0] > 50.25 || @[1] < 14.1 || @[1] > 14.8)')
          and speed_path -> 0 <> speed_path -> -1
          and latitude = (speed_path -> 0 ->> 0)::double precision
          and longitude = (speed_path -> 0 ->> 1)::double precision
        else false end
    )
  ),
  add constraint idriver_rail_osm_id_check check (
    osm_id is null or (osm_id > 0 and kind in ('switch', 'signal'))
  );

create unique index if not exists idriver_rail_osm_id_unique
  on public.idriver_rail_markers (osm_id);

grant insert (signal_bearing, speed_path, osm_id),
  update (latitude, longitude, switch_direction, switch_code, speed_kmh, signal_bearing, speed_path, note)
  on public.idriver_rail_markers to authenticated;

drop policy if exists idriver_rail_update on public.idriver_rail_markers;
create policy idriver_rail_update on public.idriver_rail_markers
  for update to authenticated
  using ((select auth.jwt()) -> 'app_metadata' ->> 'idriver_role' in ('public', 'employee'))
  with check (
    (select auth.jwt()) -> 'app_metadata' ->> 'idriver_role' in ('public', 'employee')
    and (kind <> 'signal' or signal_bearing is not null)
    and (kind <> 'speed' or speed_path is not null)
  );

drop policy if exists idriver_rail_insert on public.idriver_rail_markers;
create policy idriver_rail_insert on public.idriver_rail_markers
  for insert to authenticated
  with check (
    created_by = (select auth.uid())
    and (select auth.jwt()) -> 'app_metadata' ->> 'idriver_role' in ('public', 'employee')
    and (kind <> 'signal' or signal_bearing is not null)
    and (kind <> 'speed' or speed_path is not null)
  );

drop policy if exists idriver_rail_delete on public.idriver_rail_markers;
create policy idriver_rail_delete on public.idriver_rail_markers
  for delete to authenticated
  using (
    osm_id is null
    and created_by = (select auth.uid())
    and (select auth.jwt()) -> 'app_metadata' ->> 'idriver_role' in ('public', 'employee')
  );

notify pgrst, 'reload schema';

commit;
