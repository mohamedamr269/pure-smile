-- Keep administrator schedule responses aligned with the API's documented
-- HH:MM time format. PostgreSQL's JSON conversion of `time` values includes
-- seconds even when callers supplied only hours and minutes.

create or replace function public.admin_weekly_hours_snapshot(p_doctor text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', w.id,
      'weekday', w.weekday,
      'starts_at_local', to_char(w.starts_at_local, 'HH24:MI'),
      'ends_at_local', to_char(w.ends_at_local, 'HH24:MI')
    ) order by w.weekday, w.starts_at_local, w.ends_at_local), '[]'::jsonb)
    from public.doctor_weekly_hours w
   where w.doctor_slug = p_doctor;
$$;

create or replace function public.admin_schedule_exception_row(
  p_doctor text,
  p_date date
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', e.id,
    'exception_date', e.exception_date,
    'kind', e.kind,
    'starts_at_local', case when e.starts_at_local is null then null
      else to_char(e.starts_at_local, 'HH24:MI') end,
    'ends_at_local', case when e.ends_at_local is null then null
      else to_char(e.ends_at_local, 'HH24:MI') end,
    'reason_ar', e.reason_ar,
    'reason_en', e.reason_en
  )
    from public.schedule_exceptions e
   where e.doctor_slug = p_doctor
     and e.exception_date = p_date;
$$;

create or replace function public.admin_schedule_exceptions_snapshot(
  p_doctor text
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id', e.id,
             'exception_date', e.exception_date,
             'kind', e.kind,
             'starts_at_local', case when e.starts_at_local is null then null
               else to_char(e.starts_at_local, 'HH24:MI') end,
             'ends_at_local', case when e.ends_at_local is null then null
               else to_char(e.ends_at_local, 'HH24:MI') end,
             'reason_ar', e.reason_ar,
             'reason_en', e.reason_en
           ) order by e.exception_date desc),
         '[]'::jsonb)
    from (
      select *
        from public.schedule_exceptions e
       where e.doctor_slug = p_doctor
       order by e.exception_date desc
       limit 400
    ) e;
$$;
