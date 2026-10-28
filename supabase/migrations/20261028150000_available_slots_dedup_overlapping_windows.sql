-- Forward fix for issue #6 (duplicate appointment slot results):
-- public.available_slots looped over EVERY weekly-hours window (and every
-- 'hours' schedule exception) independently. When one doctor's day held
-- overlapping windows (observed live: Sunday 09:00-17:00 and 10:00-22:00 for
-- dr-mariam-ahmed), candidates inside the overlap were emitted once per
-- window, so available_slots returned duplicates (74 entries for 49 distinct
-- starts for teeth-cleaning on 2026-11-01).
--
-- This migration re-creates the function with IDENTICAL semantics
-- (validation order and codes, 2h lead / 30-day horizon, 15-minute grid,
-- mid-grid/mid-minute snap-up, Africa/Cairo day anchoring, doctor+service
-- checks, per-slot confirmed/pending overlap check, no_slots result shape)
-- but treats overlapping windows as the UNION of availability: windows are
-- first merged into disjoint spans (greedy sweep on the 15-min snapped
-- start), so every valid 15-minute start appears exactly once — including
-- starts available only in one of the original windows. The booked-slot
-- conflict check, duration+buffer rule, lead/horizon and `no_slots` shape
-- are untouched.
--
-- On a fresh stack the earlier files apply in order and this definition
-- wins over 20261027101500_available_slots_bounded_minutes.sql.
-- Permissions on the function are re-asserted below (same grants as before).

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
  -- Snapped minute-of-day for the window currently being merged.
  v_snap_min int;
  -- Disjoint, snap-normalized, time-ordered merged windows
  -- (overlapping/touching windows unioned).
  v_merged_starts int[] := '{}'::int[];
  v_merged_ends int[] := '{}'::int[];
  -- Last index of the merged arrays.
  v_top int;
  -- Rendered candidate for the current minute-of-day.
  v_slot_local_time time;
  v_slot_starts_at timestamptz;
  v_slot_ends_at timestamptz;
  -- Index over the merged-window arrays.
  v_i int;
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

  -- -----------------------------------------------------------------------
  -- Merge the day's windows into disjoint spans.
  --
  -- Windows are read in the same order as before (by starts_at_local), each
  -- start is snapped up onto the 15-minute grid EXACTLY as the previous
  -- version did (mid-grid/mid-minute snap-up), and a greedy sweep unions
  -- overlapping OR touching spans: a candidate mid-window counts once no
  -- matter how many windows listed it, while a start reachable only in one
  -- window is preserved. An empty/inverted window (snapped start after its
  -- end, or ending at/after midnight in minute-of-day terms) simply yields
  -- no candidates, exactly as before.
  -- -----------------------------------------------------------------------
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
      -- Greedy union: touching (start <= last end) extends the last span;
      -- otherwise a new disjoint span begins.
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

  -- -----------------------------------------------------------------------
  -- Emit every valid 15-minute start ONCE per merged span. Identical
  -- candidate rules as the previous definition: bounded minute-of-day
  -- counter (no midnight wrap), duration + buffer must fit before the
  -- span end, 2h lead through 30-day horizon, and the confirmed/pending
  -- overlap check against public.appointments.
  -- -----------------------------------------------------------------------
  for v_i in 1..coalesce(array_length(v_merged_starts, 1), 0) loop
    v_snap_min := v_merged_starts[v_i];
    v_end_min := v_merged_ends[v_i];
    -- A span that begins at/after midnight (or is empty/inverted) yields no
    -- candidates; the loop simply does not run.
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
              'label', to_char(v_slot_local_time, 'HH24:MI')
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
-- Permissions are preserved: CREATE OR REPLACE keeps the grants recorded by
-- the original migration; these statements re-assert them so the stored
-- history remains self-evidently correct.
revoke execute on function public.available_slots(text, text, date) from public;
grant execute on function public.available_slots(text, text, date) to anon, authenticated;
