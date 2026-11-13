-- Issue #166: the availability API's user-facing `label` joins the website's
-- 12-hour presentation. Patients (and the agent speaking for them) must never
-- have to translate a 24-hour "15:30" into the "3:30 PM" the booking site
-- shows, so every slot label is now the Cairo-local 12-hour wall clock in
-- `h:mm AM/PM` form (for example `3:30 PM`), including an explicit AM/PM
-- marker so morning and afternoon can never be confused.
--
-- The paired `start` value is UNCHANGED: it stays the exact UTC ISO instant
-- and remains the only input any create/reschedule operation accepts — the
-- label is a display value, never a booking argument.
--
-- This redefinition supersedes the `HH24:MI` label stamped by
-- 20261102100000_multi_service_appointments.sql (every earlier definition of
-- this function was already superseded in turn). Only the label template
-- changes; the schedule, grid, lead, horizon, and overlap rules are byte-for-
-- byte the same computation. In PostgreSQL `FM` modifies only the NEXT
-- specification, so `FMHH12:MI AM` drops the hour's leading zero while
-- minutes keep their two digits ("9:05 AM", never "9:5 AM").
--
-- The browser calls this RPC directly (the website's own date picker) and the
-- public-clinic-api `/v1/availability` route proxies it, so one definition
-- keeps every public availability path on the same label contract. The
-- staff-only `staff_available_slots` keeps its own label (internal roster
-- surface, not a public availability response).

create or replace function public.available_slots(
  p_doctor text,
  p_services text[],
  p_day date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_total_duration int;
  v_cairo_today date;
  v_cairo_max date;
  v_min_start timestamptz;
  v_max_start timestamptz;
  v_dow int;
  v_has_hours boolean;
  v_exception_kind text;
  v_win record;
  v_start_min int;
  v_end_min int;
  v_snap_min int;
  v_merged_starts int[] := '{}'::int[];
  v_merged_ends int[] := '{}'::int[];
  v_top int;
  v_slot_local_time time;
  v_slot_starts_at timestamptz;
  v_slot_ends_at timestamptz;
  v_i int;
  v_slots jsonb := '[]'::jsonb;
begin
  -- Validate doctor
  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'slots', '[]'::jsonb);
  end if;

  -- Reusable multi-service validation (active, explicit duration AND buffer
  -- per service, offered by the doctor).
  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code', 'slots', '[]'::jsonb);
  end if;
  v_total_duration := (v_validation ->> 'total_duration')::int
                    + (v_validation ->> 'total_buffer')::int;

  -- Date range check (30 days from Cairo today)
  v_cairo_today := (now() at time zone 'Africa/Cairo')::date;
  v_cairo_max := ((now() + interval '30 days') at time zone 'Africa/Cairo')::date;

  if p_day < v_cairo_today or p_day > v_cairo_max then
    return jsonb_build_object('ok', false, 'code', 'out_of_range', 'slots', '[]'::jsonb);
  end if;

  -- Automatic booking stays disabled while no weekly hours are published.
  select exists (
    select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor
  ) into v_has_hours;
  if not v_has_hours then
    return jsonb_build_object('ok', false, 'code', 'not_published', 'slots', '[]'::jsonb);
  end if;

  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = p_doctor
     and exception_date = p_day
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed', 'slots', '[]'::jsonb);
  end if;

  v_min_start := now() + interval '2 hours';
  v_max_start := now() + interval '30 days';
  v_dow := extract(dow from p_day)::int;

  -- Merge the day's windows into disjoint spans (identical greedy union as
  -- the single-service definition; issue #6).
  if v_exception_kind = 'hours' then
    for v_win in
      select starts_at_local, ends_at_local
        from public.schedule_exceptions
       where doctor_slug = p_doctor
         and exception_date = p_day
         and kind = 'hours'
       order by starts_at_local
    loop
      v_start_min := (
        floor(extract(hour from v_win.starts_at_local)::numeric) * 60
        + floor(extract(minute from v_win.starts_at_local)::numeric)
      )::int;
      if v_start_min % 15 != 0
         or extract(second from v_win.starts_at_local)::numeric > 0 then
        v_start_min := ((v_start_min / 15) + 1) * 15;
      end if;
      v_end_min := (
        floor(extract(hour from v_win.ends_at_local)::numeric) * 60
        + floor(extract(minute from v_win.ends_at_local)::numeric)
      )::int;
      v_top := coalesce(array_length(v_merged_starts, 1), 0);
      if v_top > 0 and v_start_min <= v_merged_ends[v_top] then
        if v_end_min > v_merged_ends[v_top] then
          v_merged_ends[v_top] := v_end_min;
        end if;
      else
        v_merged_starts := v_merged_starts || v_start_min;
        v_merged_ends := v_merged_ends || v_end_min;
      end if;
    end loop;
  else
    for v_win in
      select starts_at_local, ends_at_local
        from public.doctor_weekly_hours
       where doctor_slug = p_doctor
         and weekday = v_dow
       order by starts_at_local
    loop
      v_start_min := (
        floor(extract(hour from v_win.starts_at_local)::numeric) * 60
        + floor(extract(minute from v_win.starts_at_local)::numeric)
      )::int;
      if v_start_min % 15 != 0
         or extract(second from v_win.starts_at_local)::numeric > 0 then
        v_start_min := ((v_start_min / 15) + 1) * 15;
      end if;
      v_end_min := (
        floor(extract(hour from v_win.ends_at_local)::numeric) * 60
        + floor(extract(minute from v_win.ends_at_local)::numeric)
      )::int;
      v_top := coalesce(array_length(v_merged_starts, 1), 0);
      if v_top > 0 and v_start_min <= v_merged_ends[v_top] then
        if v_end_min > v_merged_ends[v_top] then
          v_merged_ends[v_top] := v_end_min;
        end if;
      else
        v_merged_starts := v_merged_starts || v_start_min;
        v_merged_ends := v_merged_ends || v_end_min;
      end if;
    end loop;
  end if;

  -- Emit every valid 15-minute start ONCE per merged span: the full
  -- multi-service interval (Σ durations + Σ buffers) must fit before the
  -- span end, with the 2h lead / 30-day horizon and the active-appointment
  -- overlap check.
  for v_i in 1..coalesce(array_length(v_merged_starts, 1), 0) loop
    v_snap_min := v_merged_starts[v_i];
    v_end_min := v_merged_ends[v_i];
    if v_snap_min < 1440 then
      v_start_min := v_snap_min;
      while v_start_min < 1440
            and v_start_min + v_total_duration <= v_end_min loop
        v_slot_local_time := time '00:00' + (v_start_min * interval '1 minute');
        v_slot_starts_at := (p_day + v_slot_local_time) at time zone 'Africa/Cairo';
        v_slot_ends_at := v_slot_starts_at + (v_total_duration * interval '1 minute');

        if v_slot_starts_at >= v_min_start and v_slot_starts_at <= v_max_start then
          if not exists (
            select 1 from public.appointments a
             where a.doctor = p_doctor
               and a.status in ('confirmed', 'pending')
               and a.starts_at is not null
               and a.ends_at is not null
               and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(v_slot_starts_at, v_slot_ends_at, '[)')
          ) then
            v_slots := v_slots || jsonb_build_object(
              'start', to_char(v_slot_starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
              -- Issue #166: patient-facing 12-hour label with an explicit
              -- AM/PM marker ("3:30 PM"); `start` above stays the UTC instant.
              'label', to_char(v_slot_local_time, 'FMHH12:MI AM')
            );
          end if;
        end if;

        v_start_min := v_start_min + 15;
      end loop;
    end if;
  end loop;

  if jsonb_array_length(v_slots) = 0 then
    return jsonb_build_object('ok', false, 'code', 'no_slots', 'slots', '[]'::jsonb);
  end if;

  return jsonb_build_object('ok', true, 'code', null, 'slots', v_slots);
end;
$$;
revoke execute on function public.available_slots(text, text[], date) from public;
grant execute on function public.available_slots(text, text[], date) to anon, authenticated;
