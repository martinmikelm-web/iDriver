begin;

alter table public.idriver_rail_markers
  drop constraint if exists idriver_rail_markers_switch_code_check;

update public.idriver_rail_markers
set switch_code = 'DOV'
where switch_code in ('ROV', 'EOV');

alter table public.idriver_rail_markers
  add constraint idriver_rail_markers_switch_code_check
  check (switch_code in ('DOV', 'U', 'Z', 'V'));

notify pgrst, 'reload schema';

commit;
