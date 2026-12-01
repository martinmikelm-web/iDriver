begin;

create table if not exists public.idriver_permission_rules (
  access_role text not null check (access_role in ('employee', 'user')),
  permission_key text not null check (permission_key ~ '^[a-z][a-z._]{1,63}$'),
  allowed boolean not null,
  primary key (access_role, permission_key)
);
alter table public.idriver_permission_rules enable row level security;
revoke all on public.idriver_permission_rules from public, anon, authenticated;

create or replace function public.idriver_current_access_role()
returns text
language sql stable security definer
set search_path = ''
as $$
  select case
    when u.raw_app_meta_data ->> 'idriver_role' not in ('public', 'employee')
      or u.raw_app_meta_data ->> 'idriver_role' is null then null
    when u.raw_app_meta_data ->> 'idriver_access_role' in ('admin', 'employee', 'user')
      then u.raw_app_meta_data ->> 'idriver_access_role'
    when u.raw_app_meta_data -> 'idriver_admin' = 'true'::jsonb then 'admin'
    when u.raw_app_meta_data ->> 'idriver_role' = 'employee' then 'employee'
    else 'user'
  end
  from auth.users as u where u.id = auth.uid();
$$;

create or replace function public.idriver_can(permission_name text, employee_default boolean, user_default boolean)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select case active_role.value
    when 'admin' then true
    when 'employee' then coalesce(rule.allowed, employee_default)
    when 'user' then coalesce(rule.allowed, user_default)
    else false
  end
  from (select public.idriver_current_access_role() as value) as active_role
  left join public.idriver_permission_rules as rule
    on rule.access_role = active_role.value and rule.permission_key = permission_name;
$$;

create or replace function public.idriver_permission_overrides(target_role text default null)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  actor_role text := public.idriver_current_access_role();
begin
  if actor_role is null or (target_role is not null and actor_role <> 'admin') then
    raise insufficient_privilege;
  end if;
  return coalesce((
    select jsonb_object_agg(permission_key, allowed) from public.idriver_permission_rules
    where access_role = coalesce(target_role, actor_role)
  ), '{}'::jsonb);
end;
$$;

create or replace function public.idriver_save_permission_rules(changes jsonb)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
begin
  if public.idriver_current_access_role() is distinct from 'admin' then
    raise insufficient_privilege;
  end if;
  if jsonb_typeof(changes) is distinct from 'array' or jsonb_array_length(changes) > 400 then
    raise exception 'Neplatný seznam oprávnění.' using errcode = '22023';
  end if;
  insert into public.idriver_permission_rules (access_role, permission_key, allowed)
  select entry.access_role, entry.permission_key, entry.allowed
    from jsonb_to_recordset(changes) as entry(access_role text, permission_key text, allowed boolean)
  on conflict (access_role, permission_key) do update set allowed = excluded.allowed;
  return true;
end;
$$;

create or replace function public.idriver_assign_access_role(target_id uuid, new_role text)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(720471901);
  if public.idriver_current_access_role() is distinct from 'admin' then
    raise insufficient_privilege;
  end if;
  if new_role is null or new_role not in ('admin', 'employee', 'user')
      or (target_id = auth.uid() and new_role <> 'admin') then
    raise exception 'Neplatná role nebo pokus o odebrání vlastní správy.' using errcode = '22023';
  end if;
  update auth.users
  set raw_app_meta_data = raw_app_meta_data || jsonb_build_object(
        'idriver_access_role', new_role, 'idriver_admin', new_role = 'admin'),
      updated_at = statement_timestamp()
  where id = target_id and raw_app_meta_data ->> 'idriver_role' in ('public', 'employee');
  return found;
end;
$$;

revoke all on function public.idriver_current_access_role() from public, anon, authenticated;
revoke all on function public.idriver_can(text, boolean, boolean) from public, anon, authenticated;
revoke all on function public.idriver_permission_overrides(text) from public, anon, authenticated;
revoke all on function public.idriver_save_permission_rules(jsonb) from public, anon, authenticated;
revoke all on function public.idriver_assign_access_role(uuid, text) from public, anon, authenticated;
grant execute on function public.idriver_current_access_role() to authenticated;
grant execute on function public.idriver_can(text, boolean, boolean) to authenticated;
grant execute on function public.idriver_permission_overrides(text) to authenticated;
grant execute on function public.idriver_save_permission_rules(jsonb) to authenticated;
grant execute on function public.idriver_assign_access_role(uuid, text) to authenticated;

-- Apply access rules to direct calls to the existing railway Data API as well.
do $$
begin
  if to_regclass('public.idriver_rail_markers') is not null then
    execute 'drop policy if exists idriver_rail_permissions on public.idriver_rail_markers';
    execute $policy$
      create policy idriver_rail_permissions on public.idriver_rail_markers
      as restrictive for all to authenticated
      using (
        (select public.idriver_can('rail.view', true, false))
        and case kind
          when 'switch' then (select public.idriver_can('rail.switches', true, false))
          when 'signal' then (select public.idriver_can('rail.signals', true, false))
            and (to_jsonb(idriver_rail_markers) ->> 'signal_bearing' is not null
              or (select public.idriver_can('rail.signals_unknown', true, false)))
          when 'speed' then (select public.idriver_can('rail.speeds', true, false))
          else false end
      )
      with check (
        (select public.idriver_can('rail.view', true, false))
        and (kind = 'switch' or (select public.idriver_can('rail.tram', true, false)))
        and case kind
          when 'switch' then (select public.idriver_can('rail.switches', true, false))
          when 'signal' then (select public.idriver_can('rail.signals', true, false))
          when 'speed' then (select public.idriver_can('rail.speeds', true, false))
          else false end
      )
    $policy$;
    execute 'drop policy if exists idriver_rail_permission_create on public.idriver_rail_markers';
    execute $policy$
      create policy idriver_rail_permission_create on public.idriver_rail_markers
      as restrictive for insert to authenticated with check (
        case when to_jsonb(idriver_rail_markers) ->> 'osm_id' is null
          then (select public.idriver_can('rail.create', true, false))
          else (select public.idriver_can('rail.edit', true, false)) end
      )
    $policy$;
    execute 'drop policy if exists idriver_rail_permission_edit on public.idriver_rail_markers';
    execute 'create policy idriver_rail_permission_edit on public.idriver_rail_markers
      as restrictive for update to authenticated using ((select public.idriver_can(''rail.edit'', true, false)))';
    execute 'drop policy if exists idriver_rail_admin_delete on public.idriver_rail_markers';
    execute $policy$
      create policy idriver_rail_admin_delete on public.idriver_rail_markers
      for delete to authenticated using (
        to_jsonb(idriver_rail_markers) ->> 'osm_id' is null
        and (select public.idriver_current_access_role()) = 'admin'
      )
    $policy$;
    execute 'drop policy if exists idriver_rail_permission_delete on public.idriver_rail_markers';
    execute 'create policy idriver_rail_permission_delete on public.idriver_rail_markers
      as restrictive for delete to authenticated using ((select public.idriver_can(''rail.delete'', true, false)))';
  end if;
end
$$;

-- Replace the presence functions when the existing presence migration is installed.
do $presence_migration$
begin
  if to_regclass('public.idriver_account_presence') is not null then
    execute $presence_functions$
create or replace function public.idriver_set_presence(tab_id uuid, is_online boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
begin
  if current_user_id is null or public.idriver_current_access_role() is null
     or (is_online and not public.idriver_can('presence.self', true, true)) then
    raise insufficient_privilege;
  end if;

  if is_online then
    insert into public.idriver_account_presence (user_id, tab_id, last_seen)
    values (current_user_id, $1, statement_timestamp())
    on conflict on constraint idriver_account_presence_pkey
    do update set last_seen = excluded.last_seen;

    delete from public.idriver_account_presence
    where user_id = current_user_id and last_seen <= statement_timestamp() - interval '1 day';
  else
    delete from public.idriver_account_presence as presence
    where presence.user_id = current_user_id and presence.tab_id = $1;
  end if;

  return true;
end;
$$;

create or replace function public.idriver_online_users(account_ids uuid[])
returns table (user_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.idriver_current_access_role() is distinct from 'admin' then
    raise insufficient_privilege;
  end if;

  if cardinality(account_ids) > 25 then
    raise exception 'Příliš mnoho účtů v požadavku.' using errcode = '22023';
  end if;

  return query
    select distinct presence.user_id
    from public.idriver_account_presence as presence
    where presence.user_id = any(account_ids)
      and presence.last_seen > statement_timestamp() - interval '90 seconds';
end;
$$;

revoke all on function public.idriver_set_presence(uuid, boolean) from public, anon, authenticated;
revoke all on function public.idriver_online_users(uuid[]) from public, anon, authenticated;
grant execute on function public.idriver_set_presence(uuid, boolean) to authenticated;
grant execute on function public.idriver_online_users(uuid[]) to authenticated;

    $presence_functions$;
  end if;
end;
$presence_migration$;

notify pgrst, 'reload schema';
commit;
