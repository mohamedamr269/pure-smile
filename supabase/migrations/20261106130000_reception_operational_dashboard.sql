-- Receptionist operational dashboard (issue #88).
--
-- One server-side operational seam for the staff panel: Cairo-today and
-- upcoming appointment counts, a status breakdown, doctor workload, and
-- new/returning patient activity — all aggregates only, restricted to the
-- data staff already share through the appointment/roster seam.
--
-- Boundary doctrine (unchanged):
--   * Access is verified inside the function with the shared `is_staff()`
--     gate (same boundary as `staff_appointment_roster`), so the receptionist
--     and the administrator both read this operational view. The EXECUTE
--     grant on `authenticated` plus the internal gate keep anonymous callers
--     out, exactly like the roster RPC.
--   * NO finance fields exist in this response — no revenue, no expenses, no
--     net totals, no ledger rows, and no `admin_clinic_analytics` redelegation.
--     The finance ledger stays administrator-only via RLS (issue #49) and the
--     full analytics report stays gated on `is_clinic_administrator()`
--     (issue #52); the administrator's existing dashboard is untouched.
--   * The response carries aggregate counts only (no patient names, phones,
--     e-mails, or per-appointment rows), so no PHI beyond the reception
--     roster permission is copied to the browser.
--
-- Filters combine server-side (date window, doctor, service, status) with
-- the same service-matching doctrine as `admin_clinic_analytics`: itemized
-- `appointment_services` rows when present, otherwise the legacy single
-- `service` column.

create or replace function public.reception_operational_dashboard(
  p_date_from date default null,
  p_date_to date default null,
  p_doctor text default null,
  p_service text default null,
  p_status text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_doctor text := nullif(btrim(coalesce(p_doctor, '')), '');
  v_service text := nullif(btrim(coalesce(p_service, '')), '');
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
  v_from date;
  v_to date;
  v_denied jsonb := jsonb_build_object(
    'ok', false,
    'code', 'forbidden',
    'date_range', jsonb_build_object('from', null::date, 'to', null::date),
    'cairo_today', v_today,
    'filters', jsonb_build_object('doctor', v_doctor, 'service', v_service, 'status', v_status),
    'summary', jsonb_build_object(
      'total_appointments', 0,
      'today', 0,
      'upcoming', 0,
      'unique_patients', 0,
      'status_breakdown', jsonb_build_object(
        'pending', 0, 'confirmed', 0, 'cancelled', 0, 'completed', 0
      )
    ),
    'doctor_workload', '[]'::jsonb,
    'patient_activity', jsonb_build_object(
      'new_patients', 0,
      'returning_patients', 0,
      'per_day', '[]'::jsonb
    )
  );
  v_total bigint;
  v_today_count bigint;
  v_upcoming_count bigint;
  v_unique_patients bigint;
  v_status_breakdown jsonb;
  v_doctor_workload jsonb;
  v_new_patients bigint;
  v_returning_patients bigint;
  v_activity_per_day jsonb;
begin
  -- Staff-only operational seam: the receptionist and the administrator
  -- share it; anonymous callers and unauthenticated tokens never read it.
  if not public.is_staff() then
    return v_denied;
  end if;

  -- Default window: Cairo today through the next seven Cairo days, matching
  -- the operational "today + upcoming" horizon. An inverted or oversized
  -- range is refused, not silently clamped.
  v_from := coalesce(p_date_from, v_today);
  v_to := coalesce(p_date_to, v_today + 7);

  if v_from > v_to or v_to > v_from + 365 then
    return v_denied || jsonb_build_object('code', 'invalid_date_range');
  end if;

  if v_status is not null
     and v_status not in ('pending', 'confirmed', 'cancelled', 'completed') then
    return v_denied || jsonb_build_object('code', 'invalid_status');
  end if;

  with filtered as (
    select
      a.id,
      a.doctor,
      a.status,
      a.appointment_date,
      -- Patient identity follows the roster's composite key: the linked
      -- reusable record when present, the booking phone for legacy rows.
      -- The dashboard consumes this key only server-side; callers receive
      -- aggregate counts, never the key values.
      coalesce(a.patient_record_id::text, a.phone) as patient_key
    from public.appointments a
    where a.appointment_date between v_from and v_to
      and (v_doctor is null or a.doctor = v_doctor)
      and (v_status is null or a.status = v_status)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = a.id
          )
          and a.service = v_service
        )
      )
  ),
  day_visits as (
    -- One patient counted once per day regardless of how many visits that
    -- day carries (issue #47 multi-service bookings stay one activity).
    select distinct appointment_date, patient_key
    from filtered
    where patient_key is not null
  ),
  first_ever as (
    -- The patient's first appointment ever, over the full history — not
    -- just the filtered window — so "returning" reflects real prior visits.
    select coalesce(a.patient_record_id::text, a.phone) as patient_key,
           min(a.appointment_date) as first_date
    from public.appointments a
    where a.patient_record_id is not null or a.phone is not null
    group by 1
  )
  select
    (select count(*) from filtered),
    (select count(*) from filtered where appointment_date = v_today),
    (select count(*) from filtered
      where appointment_date >= v_today
        and status in ('pending', 'confirmed')),
    (select count(distinct patient_key) from filtered),
    jsonb_build_object(
      'pending', (select count(*) from filtered where status = 'pending'),
      'confirmed', (select count(*) from filtered where status = 'confirmed'),
      'cancelled', (select count(*) from filtered where status = 'cancelled'),
      'completed', (select count(*) from filtered where status = 'completed')
    ),
    (
      select coalesce(jsonb_agg(w order by (w ->> 'total')::int desc, w ->> 'doctor_slug'), '[]'::jsonb)
      from (
        select jsonb_build_object(
          'doctor_slug', d.slug,
          'doctor_name_ar', d.name_ar,
          'doctor_name_en', d.name_en,
          'total', count(v.id),
          'confirmed', count(v.id) filter (where v.status = 'confirmed'),
          'completed', count(v.id) filter (where v.status = 'completed')
        ) as w
        from public.doctors d
        join filtered v on v.doctor = d.slug
        where (v_doctor is null or d.slug = v_doctor)
        group by d.slug, d.name_ar, d.name_en
      ) doc_sub
    ),
    (
      select count(*)
      from day_visits dv
      left join first_ever fe on fe.patient_key = dv.patient_key
      where fe.first_date = dv.appointment_date
    ),
    (
      -- A patient whose first-ever visit is NOT this day (including the
      -- impossible-to-match safety case) counts as returning.
      select count(*)
      from day_visits dv
      left join first_ever fe on fe.patient_key = dv.patient_key
      where coalesce(fe.first_date, dv.appointment_date - 1) <> dv.appointment_date
    ),
    (
      select coalesce(jsonb_agg(d order by d ->> 'date'), '[]'::jsonb)
      from (
        select jsonb_build_object(
          'date', dv.appointment_date,
          'new_patients', count(*) filter (where fe.first_date = dv.appointment_date),
          'returning_patients', count(*) filter (where coalesce(fe.first_date, dv.appointment_date - 1) <> dv.appointment_date)
        ) as d
        from day_visits dv
        left join first_ever fe on fe.patient_key = dv.patient_key
        group by dv.appointment_date
      ) act_sub
    )
  into
    v_total,
    v_today_count,
    v_upcoming_count,
    v_unique_patients,
    v_status_breakdown,
    v_doctor_workload,
    v_new_patients,
    v_returning_patients,
    v_activity_per_day;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'date_range', jsonb_build_object('from', v_from, 'to', v_to),
    'cairo_today', v_today,
    'filters', jsonb_build_object('doctor', v_doctor, 'service', v_service, 'status', v_status),
    'summary', jsonb_build_object(
      'total_appointments', v_total,
      'today', v_today_count,
      'upcoming', v_upcoming_count,
      'unique_patients', v_unique_patients,
      'status_breakdown', coalesce(v_status_breakdown, jsonb_build_object())
    ),
    'doctor_workload', v_doctor_workload,
    'patient_activity', jsonb_build_object(
      'new_patients', v_new_patients,
      'returning_patients', v_returning_patients,
      'per_day', v_activity_per_day
    )
  );
end;
$$;

comment on function public.reception_operational_dashboard(date, date, text, text, text) is
  'Staff-only aggregate operational dashboard (issue #88). Aggregates only; carries no finance, ledger, or admin analytics data and no patient contact columns.';

-- Anonymous callers and direct table readers never reach the seam: EXECUTE
-- belongs to authenticated staff sessions and the internal gate re-verifies
-- `is_staff()` on every call (defense in depth, matching the roster RPC).
revoke execute on function public.reception_operational_dashboard(date, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.reception_operational_dashboard(date, date, text, text, text)
  to authenticated;
