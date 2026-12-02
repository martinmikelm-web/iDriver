begin;
create extension if not exists btree_gist;
create table if not exists public.idriver_pay_rates (
  code text not null,
  valid_from date not null,
  valid_to date not null check (valid_to >= valid_from),
  amount numeric(12,4) not null check (amount >= 0),
  clause text not null,
  source text not null,
  primary key (code, valid_from),
  exclude using gist (code with =, daterange(valid_from, valid_to, '[]') with &&)
);
alter table public.idriver_pay_rates enable row level security;
revoke all on public.idriver_pay_rates from public, anon, authenticated;
grant select on public.idriver_pay_rates to authenticated;
drop policy if exists pay_rate_read on public.idriver_pay_rates;
create policy pay_rate_read on public.idriver_pay_rates for select to authenticated
  using ((select public.idriver_can('shifts.pay', true, false)));

create table if not exists public.idriver_pay_profiles (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  quarter date not null check (extract(day from quarter) = 1 and extract(month from quarter) in (1,4,7,10)),
  profession text not null check (profession in ('tram','tram_instructor','bus','bus_instructor','metro','metro_instructor')),
  average_hourly numeric(10,2) not null check (average_hourly > 0),
  individual_tariff numeric(10,2) check (individual_tariff > 0),
  uneven boolean not null,
  primary key (user_id, quarter)
);
alter table public.idriver_pay_profiles enable row level security;
revoke all on public.idriver_pay_profiles from public, anon, authenticated;
grant select on public.idriver_pay_profiles to authenticated;
grant insert (quarter, profession, average_hourly, individual_tariff, uneven),
      update (quarter, profession, average_hourly, individual_tariff, uneven)
  on public.idriver_pay_profiles to authenticated;
drop policy if exists pay_own on public.idriver_pay_profiles;
create policy pay_own on public.idriver_pay_profiles for all to authenticated
  using (user_id = (select auth.uid()) and (select public.idriver_can('shifts.pay', true, false)))
  with check (user_id = (select auth.uid()) and (select public.idriver_can('shifts.pay', true, false)));

insert into public.idriver_pay_rates (code, valid_from, valid_to, amount, clause, source)
select code, date '2026-01-01', date '2026-12-31', amount, clause,
       'https://portal.dopravniodborypraha.cz/public_doc.php?id=7#page=1'
from (values
  ('tram',269.50,'2.1'), ('tram_instructor',278.70,'2.1'),
  ('bus',269.50,'2.1'), ('bus_instructor',278.70,'2.1'),
  ('metro',313.30,'2.1'), ('metro_instructor',363.50,'2.1'),
  ('night',0.10,'4.3'), ('weekend',0.35,'4.4'), ('afternoon',0.015,'4.27'),
  ('split',5.20,'4.31'), ('uneven',0.005,'4.35'),
  ('collective_bonus',0.10,'5.1'), ('overtime',0.25,'4.1'), ('holiday',1.00,'4.2'), ('historic',6.20,'4.32'), ('trolley',6.20,'4.34')
) as rates(code, amount, clause)
on conflict (code, valid_from) do nothing;
notify pgrst, 'reload schema';
commit;
