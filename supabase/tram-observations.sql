-- First create a Vault secret named idriver_golemio_key with the Golemio API key.
begin;
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create schema if not exists idriver_collector;
revoke all on schema idriver_collector from public, anon, authenticated;

create table if not exists idriver_collector.requests (
  id bigint primary key,
  requested_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text,
  observations integer
);

create table if not exists idriver_collector.tram_positions (
  service_day date not null,
  trip_id text not null,
  trip_started_at timestamptz not null,
  vehicle text not null,
  observed_at timestamptz not null,
  line text not null,
  origin_line text,
  duty text,
  headsign text,
  longitude double precision not null,
  latitude double precision not null,
  delay_seconds numeric,
  last_stop jsonb,
  next_stop jsonb,
  primary key (service_day, trip_id, trip_started_at, vehicle, observed_at)
);
alter table idriver_collector.tram_positions add column if not exists source_feature jsonb;
create index if not exists tram_positions_day_line
  on idriver_collector.tram_positions(service_day, line, duty);

create or replace function idriver_collector.capture()
returns void language plpgsql set search_path = '' as $$
declare
  api_key text;
  pending record;
  saved integer;
begin
  if not pg_try_advisory_xact_lock(2080246810) then return; end if;
  select decrypted_secret into api_key
    from vault.decrypted_secrets where name = 'idriver_golemio_key' limit 1;
  if coalesce(api_key, '') = '' then
    raise exception 'Vault secret idriver_golemio_key is missing';
  end if;

  for pending in
    select q.id, r.status_code, r.content, coalesce(r.timed_out, false) as timed_out
    from idriver_collector.requests q join net._http_response r on r.id = q.id
    where q.finished_at is null
  loop
    begin
      if pending.status_code = 200 and not pending.timed_out then
        if jsonb_typeof(pending.content::jsonb->'features') is distinct from 'array' then
          raise exception 'Invalid Golemio payload';
        end if;
        insert into idriver_collector.tram_positions
          (service_day, trip_id, trip_started_at, vehicle, observed_at, line, origin_line,
           duty, headsign, longitude, latitude, delay_seconds, last_stop, next_stop, source_feature)
        select (s.started at time zone 'Europe/Prague')::date, g->>'trip_id', s.started,
               t->>'vehicle_registration_number', s.observed, g->>'route_short_name',
               t->>'origin_route_name', t->>'sequence_id', g->>'trip_headsign',
               (coordinates->>0)::double precision, (coordinates->>1)::double precision,
               case when jsonb_typeof(p->'delay'->'actual') = 'number' then (p->'delay'->>'actual')::numeric end,
               case when jsonb_typeof(p->'last_stop') = 'object' then
                 p->'last_stop' || jsonb_strip_nulls(jsonb_build_object(
                   'arrival_delay_seconds', p->'delay'->'last_stop_arrival',
                   'departure_delay_seconds', p->'delay'->'last_stop_departure'))
               end, p->'next_stop', feature
        from jsonb_array_elements(pending.content::jsonb->'features') as f(feature)
        cross join lateral (select feature->'properties'->'trip' t, feature->'properties'->'last_position' p,
                                   feature->'geometry'->'coordinates' coordinates) data
        cross join lateral (select t->'gtfs' g) gtfs
        cross join lateral (select (t->>'start_timestamp')::timestamptz started,
                                   (p->>'origin_timestamp')::timestamptz observed) s
        where g->>'route_type' = '0' and t->>'vehicle_registration_number' ~ '^[0-9]+$'
          and nullif(g->>'trip_id', '') is not null and nullif(g->>'route_short_name', '') is not null
          and (p->>'is_canceled') is distinct from 'true'
          and feature->'geometry'->>'type' = 'Point'
          and jsonb_typeof(coordinates->0) = 'number' and jsonb_typeof(coordinates->1) = 'number'
          and (coordinates->>0)::double precision between -180 and 180
          and (coordinates->>1)::double precision between -90 and 90
          and s.started is not null and s.observed between now() - interval '10 minutes' and now() + interval '30 seconds'
        on conflict do nothing;
        get diagnostics saved = row_count;
        update idriver_collector.requests set finished_at = now(), outcome = 'ok', observations = saved where id = pending.id;
      else
        update idriver_collector.requests set finished_at = now(),
          outcome = case when pending.timed_out then 'timeout' else 'HTTP ' || coalesce(pending.status_code::text, 'error') end
        where id = pending.id;
      end if;
    exception when others then
      update idriver_collector.requests set finished_at = now(), outcome = 'parse error ' || sqlstate where id = pending.id;
    end;
  end loop;

  update idriver_collector.requests set finished_at = now(), outcome = 'response missing'
    where finished_at is null and requested_at < now() - interval '10 minutes';
  delete from idriver_collector.requests where requested_at < now() - interval '7 days';
  insert into idriver_collector.requests(id)
  values (net.http_get(url := 'https://api.golemio.cz/v2/vehiclepositions',
    params := jsonb_build_object('limit', 10000),
    headers := jsonb_build_object('X-Access-Token', api_key), timeout_milliseconds := 20000));
end;
$$;
revoke all on function idriver_collector.capture() from public, anon, authenticated;

create index if not exists tram_positions_day_vehicle
  on idriver_collector.tram_positions(service_day, vehicle);

drop function if exists public.idriver_tram_observed_day(date,text,text);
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

create or replace function public.idriver_tram_observed_trip(wanted_day date, wanted_trip text,
  wanted_start timestamptz, wanted_vehicle text)
returns table (observed_at timestamptz, latitude double precision, longitude double precision,
               delay_seconds numeric, last_stop jsonb, next_stop jsonb)
language sql stable set search_path = '' as $$
  select p.observed_at, p.latitude, p.longitude, p.delay_seconds, p.last_stop, p.next_stop
  from idriver_collector.tram_positions p
  where p.service_day = wanted_day and p.trip_id = wanted_trip and p.trip_started_at = wanted_start
    and p.vehicle = wanted_vehicle
  order by p.observed_at;
$$;

grant usage on schema idriver_collector to service_role;
grant select on idriver_collector.tram_positions to service_role;
revoke all on function public.idriver_tram_observed_day(date,text,text,text) from public, anon, authenticated;
revoke all on function public.idriver_tram_observed_trip(date,text,timestamptz,text) from public, anon, authenticated;
grant execute on function public.idriver_tram_observed_day(date,text,text,text) to service_role;
grant execute on function public.idriver_tram_observed_trip(date,text,timestamptz,text) to service_role;

create or replace function public.idriver_tram_observed_source(wanted_day date, wanted_trip text,
  wanted_start timestamptz, wanted_vehicle text)
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(p.source_feature order by p.observed_at), '[]'::jsonb)
  from idriver_collector.tram_positions p
  where p.service_day = wanted_day and p.trip_id = wanted_trip and p.trip_started_at = wanted_start
    and p.vehicle = wanted_vehicle and p.source_feature is not null;
$$;

create or replace function public.idriver_tram_collection_status()
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('last_success_at', (
    select max(q.finished_at) from idriver_collector.requests q where q.outcome = 'ok'
  ), 'latest_outcome', (
    select q.outcome from idriver_collector.requests q where q.finished_at is not null
    order by q.requested_at desc limit 1
  ));
$$;

revoke all on function public.idriver_tram_observed_source(date,text,timestamptz,text) from public, anon, authenticated;
revoke all on function public.idriver_tram_collection_status() from public, anon, authenticated;
grant select on idriver_collector.requests to service_role;
grant execute on function public.idriver_tram_observed_source(date,text,timestamptz,text) to service_role;
grant execute on function public.idriver_tram_collection_status() to service_role;

select cron.schedule('idriver-golemio-tram-archive', '* * * * *', 'select idriver_collector.capture()');
commit;
