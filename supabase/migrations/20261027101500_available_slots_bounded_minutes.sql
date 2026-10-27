-- Forward fix for an already-applied migration (issue #2, hotfix):
-- public.available_slots could loop FOREVER.
--
-- The version of public.available_slots created in
-- 20261027093000_online_booking.sql advanced each slot candidate as a
-- PostgreSQL `time` value: `v_slot_local_time := v_slot_local_time + interval
-- '15 minutes'`. A `time` WRAPS at midnight, so for any window ending at
-- 23:59 the comparison `candidate + duration <= ends_at_local` becomes
-- 00:xx <= 23:59 = true right after the last in-window candidate (23:45) and
-- the inner loop never terminates (the RPC hangs until the connection is
-- killed). Starts past 23:30 in such a window even compared true as wrapped
-- values, so out-of-window slots could be emitted beforehand.
--
-- This migration re-creates the function with IDENTICAL semantics
-- (validation order and codes, 2h lead / 30-day horizon, 15-minute grid,
-- mid-grid/mid-minute snap-up, Africa/Cairo day anchoring, doctor+service
-- checks, per-slot confirmed/pending overlap check, no_slots result shape)
-- but advances a bounded integer minute-of-day counter instead. Per-window
-- work is O(window length / 15) ≈ at most 96 candidate steps for a full day.
--
-- The applied migration file itself is intentionally left untouched so its
-- recorded checksum in supabase_migrations.schema_migrations stays valid.
-- On a fresh stack both files apply in order and this definition wins.

create or replace function public.available_slots(
  p_doctor text,
  p_service text,
  p_day date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_cairo_today date;
  v_cairo_max date;
  v_min_start timestamptz;
  v_max_start timestamptz;
  v_dow int;
  v_has_hours boolean;
  v_exception_kind text;
  v_win record;
  -- Minute-of-day counters (0..1440): bounded, no midnight wrap.
  v_start_min int;
  v_end_min int;
  -- Rendered candidate for the current minute-of-day.
  v_slot_local_time time;
  v_slot_starts_at timestamptz;
  v_slot_ends_at timestamptz;
  v_slots jsonb := '[]'::jsonb;
begin
  -- Validate doctor
  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'slots', '[]'::jsonb);
  end if;

  -- Validate service, duration and buffer (both must be explicitly set; no default buffer)
  select duration_minutes, buffer_minutes
    into v_duration, v_buffer
    from public.services
   where slug = p_service and is_active;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'slots', '[]'::jsonb);
  end if;

  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'no_duration', 'slots', '[]'::jsonb);
  end if;

  -- Check doctor offers service
  if not exists (
    select 1 from public.doctor_services
    where doctor_slug = p_doctor and service_slug = p_service
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_offered', 'slots', '[]'::jsonb);
  end if;

  -- Date range check (30 days from Cairo today)
  v_cairo_today := (now() at time zone 'Africa/Cairo')::date;
  v_cairo_max := ((now() + interval '30 days') at time zone 'Africa/Cairo')::date;

  if p_day < v_cairo_today or p_day > v_cairo_max then
    return jsonb_build_object('ok', false, 'code', 'out_of_range', 'slots', '[]'::jsonb);
  end if;

  -- Check if doctor has weekly hours at all (automatic booking disabled when schedule absent)
  select exists (
    select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor
  ) into v_has_hours;

  if not v_has_hours then
    return jsonb_build_object('ok', false, 'code', 'not_published', 'slots', '[]'::jsonb);
  end if;

  -- Check exceptions for p_day
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = p_doctor
     and exception_date = p_day
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed', 'slots', '[]'::jsonb);
  end if;

  v_total_duration := v_duration + v_buffer;
  v_min_start := now() + interval '2 hours';
  v_max_start := now() + interval '30 days';
  v_dow := extract(dow from p_day)::int;

  if v_exception_kind = 'hours' then
    for v_win in
      select starts_at_local, ends_at_local
        from public.schedule_exceptions
       where doctor_slug = p_doctor
         and exception_date = p_day
         and kind = 'hours'
       order by starts_at_local
    loop
      -- First candidate: snap up onto the 15-minute grid (bookings start on
      -- :00/:15/:30/:45 even when a window begins mid-grid or mid-minute).
      v_start_min := (
        floor(extract(hour from v_win.starts_at_local)::numeric) * 60
        + floor(extract(minute from v_win.starts_at_local)::numeric)
      )::int;
      if v_start_min % 15 != 0
         or extract(second from v_win.starts_at_local)::numeric > 0 then
        v_start_min := ((v_start_min / 15) + 1) * 15;
      end if;
      -- Bounded end of window in the same minute-of-day encoding.
      v_end_min := (
        floor(extract(hour from v_win.ends_at_local)::numeric) * 60
        + floor(extract(minute from v_win.ends_at_local)::numeric)
      )::int;
      -- A window that starts after midnight (or is empty/inverted) yields no
      -- candidates; the loop simply does not run.
      if v_start_min < 1440 then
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
                'label', to_char(v_slot_local_time, 'HH24:MI')
              );
            end if;
          end if;

          v_start_min := v_start_min + 15;
        end loop;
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
      -- First candidate: snap up onto the 15-minute grid (bookings start on
      -- :00/:15/:30/:45 even when a window begins mid-grid or mid-minute).
      v_start_min := (
        floor(extract(hour from v_win.starts_at_local)::numeric) * 60
        + floor(extract(minute from v_win.starts_at_local)::numeric)
      )::int;
      if v_start_min % 15 != 0
         or extract(second from v_win.starts_at_local)::numeric > 0 then
        v_start_min := ((v_start_min / 15) + 1) * 15;
      end if;
      -- Bounded end of window in the same minute-of-day encoding.
      v_end_min := (
        floor(extract(hour from v_win.ends_at_local)::numeric) * 60
        + floor(extract(minute from v_win.ends_at_local)::numeric)
      )::int;
      -- A window that starts after midnight (or is empty/inverted) yields no
      -- candidates; the loop simply does not run.
      if v_start_min < 1440 then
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
                'label', to_char(v_slot_local_time, 'HH24:MI')
              );
            end if;
          end if;

          v_start_min := v_start_min + 15;
        end loop;
      end if;
    end loop;
  end if;

  if jsonb_array_length(v_slots) = 0 then
    return jsonb_build_object('ok', false, 'code', 'no_slots', 'slots', '[]'::jsonb);
  end if;

  return jsonb_build_object('ok', true, 'code', null, 'slots', v_slots);
end;
$$;
-- Permissions are preserved: CREATE OR REPLACE keeps the grants recorded by
-- the original migration; these statements re-assert them so the stored
-- history remains self-evidently correct.
revoke execute on function public.available_slots(text, text, date) from public;
grant execute on function public.available_slots(text, text, date) to anon, authenticated;
