begin;
create table if not exists public.idriver_mobilni_snapshot (
  id integer primary key check (id = 1),
  snapshot jsonb not null
);
alter table public.idriver_mobilni_snapshot enable row level security;
revoke all on public.idriver_mobilni_snapshot from public, anon, authenticated;
grant select, insert, update on public.idriver_mobilni_snapshot to service_role;

create or replace function public.idriver_save_mobilni_snapshot(new_snapshot jsonb)
returns void language sql set search_path = '' as $$
  insert into public.idriver_mobilni_snapshot as current_snapshot (id, snapshot)
  values (1, new_snapshot)
  on conflict (id) do update set snapshot = excluded.snapshot
  where (current_snapshot.snapshot ->> 'updated_at')::timestamptz <
        (excluded.snapshot ->> 'updated_at')::timestamptz;
$$;
revoke all on function public.idriver_save_mobilni_snapshot(jsonb) from public, anon, authenticated;
grant execute on function public.idriver_save_mobilni_snapshot(jsonb) to service_role;
commit;
