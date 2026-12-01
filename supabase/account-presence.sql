begin;

create table if not exists public.idriver_account_presence (
  user_id uuid not null references auth.users(id) on delete cascade,
  tab_id uuid not null,
  last_seen timestamptz not null,
  primary key (user_id, tab_id)
);

alter table public.idriver_account_presence enable row level security;
revoke all on public.idriver_account_presence from public, anon, authenticated;

create or replace function public.idriver_set_presence(tab_id uuid, is_online boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
begin
  if current_user_id is null
     or coalesce(auth.jwt() -> 'app_metadata' ->> 'idriver_role', '') not in ('public', 'employee') then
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
  if auth.uid() is null
     or coalesce(auth.jwt() -> 'app_metadata' -> 'idriver_admin', 'false'::jsonb) <> 'true'::jsonb
     or coalesce(auth.jwt() -> 'app_metadata' ->> 'idriver_role', '') not in ('public', 'employee') then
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

notify pgrst, 'reload schema';

commit;
