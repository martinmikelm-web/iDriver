-- Optimize archive search without changing stored positions or the collector schedule.
begin;
create index if not exists tram_positions_day_origin_line
  on idriver_collector.tram_positions(service_day, origin_line);

create or replace function public.idriver_tram_observed_day(wanted_day date, wanted_line text, wanted_order text, wanted_vehicle text default '')
returns jsonb language plpgsql stable set search_path = '' as $$
declare
  positions text := 'select trip_id, trip_started_at, vehicle, line, origin_line, duty, headsign, observed_at
    from idriver_collector.tram_positions where service_day = $1';
  filters text := '';
  source text;
  result jsonb;
begin
  if wanted_vehicle <> '' then
    filters := filters || ' and vehicle = $4';
  end if;
  if wanted_order <> '' then
    filters := filters || ' and ltrim(duty, ''0'') = ltrim($3, ''0'')';
  end if;
  source := positions || filters;
  if wanted_line <> '' then
    source := source || ' and line = $2 union all ' || positions ||
      filters || ' and origin_line = $2 and line <> $2';
  end if;
  execute 'select coalesce(jsonb_agg(to_jsonb(trips) order by first_seen, trip_id, vehicle), ''[]''::jsonb)
    from (
      select trip_id, trip_started_at, vehicle, line, origin_line, duty, max(headsign) as headsign,
        min(observed_at) as first_seen, max(observed_at) as last_seen, count(*) as points
      from (' || source || ') positions
      group by trip_id, trip_started_at, vehicle, line, origin_line, duty
    ) trips'
    into result using wanted_day, wanted_line, wanted_order, wanted_vehicle;
  return result;
end;
$$;

revoke all on function public.idriver_tram_observed_day(date,text,text,text) from public, anon, authenticated;
grant execute on function public.idriver_tram_observed_day(date,text,text,text) to service_role;
analyze idriver_collector.tram_positions;
commit;
