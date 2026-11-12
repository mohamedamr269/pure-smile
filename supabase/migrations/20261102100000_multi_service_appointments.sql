-- Multiple services in one appointment (issue #47).
--
-- Model:
--   * One appointment still reserves ONE contiguous doctor interval:
--     [starts_at, starts_at + Σ durations + Σ buffers), anchored exactly as
--     before. `appointments.duration_minutes` / `buffer_minutes` become the
--     SUM of the selected services' configured values, maintained by every
--     writable path, so the overlap exclusion constraint (doctor and
--     same-patient), the notification trigger's anchored times, and
--     rescheduling keep working unchanged, and legacy single-service rows
--     (with no itemized rows) remain fully valid and readable.
--   * The selected services live in `appointment_services` (itemized copies
--     of each service's configured duration/buffer at booking time). Viewers
--     fall back to the appointment's legacy `service` column when a row has
--     no itemized services, so pre-existing single-service appointments stay
--     readable without any data migration.
--   * Server-authoritative business rules — never frontend-only:
--       – every selected service must be active AND offered by the chose
--         doctor (`not_offered`),
--       – every selected service must have BOTH an explicit duration (> 0)
--         and buffer (>= 0): a missing value makes the combination
--         unavailable (`no_duration`),
--       – availability (public and staff) is generated against the FULL
--         multi-service interval on the same 15-minute grid.
--   * Concurrency: booking staff/online creation still locks the doctor row
--     and rides the same exclusion constraints, so concurrent online and
--     staff attempts can never overlap.

-- ---------------------------------------------------------------------------
-- Itemized services per appointment
-- ---------------------------------------------------------------------------
create table if not exists public.appointment_services (
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  service text not null references public.services (slug),
  -- Display/booking order of the service within the visit (0-based).
  position integer not null default 0 check (position >= 0),
  -- Itemized copies of the configured schedule values at booking time so a
  -- later service reconfiguration never rewrites history.
  duration_minutes integer not null check (duration_minutes > 0),
  buffer_minutes integer not null check (buffer_minutes >= 0),
  primary key (appointment_id, service)
);

create index if not exists idx_appointment_services_service
  on public.appointment_services (service);

alter table public.appointment_services enable row level security;
-- Itemized rows are read through the server-authoritative RPCs (roster,
-- self-service) and the deployment-only confirmation e-mail worker
-- (service_role). No direct anonymous/authenticated surface exists.
revoke all on table public.appointment_services from anon, authenticated;
grant select on table public.appointment_services to service_role;

-- ---------------------------------------------------------------------------
-- Reusable server-side business validation (issue #47): one validator serves
-- availability, online booking, and staff creation/update so no frontend
-- rule can drift from the database.
-- ---------------------------------------------------------------------------
create or replace function public.validate_doctor_services(
  p_doctor text,
  p_services text[]
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_list text[];
  v_slug text;
  v_duration int;
  v_buffer int;
  v_total_duration int := 0;
  v_total_buffer int := 0;
  v_items jsonb := '[]'::jsonb;
  v_position int := 0;
begin
  -- Normalize: trim, drop nulls/empties, collapse duplicates. An empty
  -- selection is invalid (a visit without a service cannot exist).
  select array_agg(x order by first_position)
    into v_list
    from (
      select x, min(position) as first_position
        from unnest(coalesce(p_services, '{}')) with ordinality as input_service(x, position)
       where x is not null and btrim(x) <> ''
       group by x
    ) ordered_services;
  v_list := coalesce(v_list, '{}'::text[]);

  if coalesce(array_length(v_list, 1), 0) = 0
     or coalesce(array_length(p_services, 1), 0) != array_length(v_list, 1) then
    return jsonb_build_object(
      'ok', false,
      'code', case
        when coalesce(array_length(p_services, 1), 0) > 0
             and array_length(v_list, 1) != array_length(p_services, 1)
          then 'duplicate_service'
        else 'unavailable'
      end
    );
  end if;

  -- Every selected service must be active with an EXPLICIT duration and
  -- buffer (issue #2: never assume either). First miss decides the code,
  -- mirroring the single-service validation order.
  foreach v_slug in array v_list loop
    select duration_minutes, buffer_minutes
      into v_duration, v_buffer
      from public.services
     where slug = v_slug and is_active;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'unavailable');
    end if;
    if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
      return jsonb_build_object('ok', false, 'code', 'no_duration');
    end if;
  end loop;

  -- Every selected service must be offered by the doctor.
  if exists (
    select 1
      from unnest(v_list) as s(slug)
     where not exists (
       select 1 from public.doctor_services ds
        where ds.doctor_slug = p_doctor and ds.service_slug = s.slug
     )
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_offered');
  end if;

  -- Itemized totals: the reserved interval is Σ durations + Σ buffers.
  foreach v_slug in array v_list loop
    select duration_minutes, buffer_minutes
      into v_duration, v_buffer
      from public.services
     where slug = v_slug and is_active;
    v_total_duration := v_total_duration + v_duration;
    v_total_buffer := v_total_buffer + v_buffer;
    v_items := v_items || jsonb_build_object(
      'service', v_slug,
      'position', v_position,
      'duration_minutes', v_duration,
      'buffer_minutes', v_buffer
    );
    v_position := v_position + 1;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'services', v_list,
    'items', v_items,
    'total_duration', v_total_duration,
    'total_buffer', v_total_buffer
  );
end;
$$;
revoke execute on function public.validate_doctor_services(text, text[]) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Itemization writer: one copy per selected service inside one transaction.
-- ---------------------------------------------------------------------------
create or replace function public.stamp_appointment_services(
  p_appointment_id uuid,
  p_services text[]
)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_position int := 0;
  v_item record;
begin
  v_validation := public.validate_doctor_services(
    (select doctor from public.appointments where id = p_appointment_id),
    p_services
  );
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return v_validation;
  end if;

  delete from public.appointment_services where appointment_id = p_appointment_id;
  for v_item in
    select * from jsonb_to_recordset(v_validation -> 'items')
      as x(service text, position int, duration_minutes int, buffer_minutes int)
    order by x.position
  loop
    insert into public.appointment_services
      (appointment_id, service, position, duration_minutes, buffer_minutes)
    values
      (p_appointment_id, v_item.service, v_position, v_item.duration_minutes, v_item.buffer_minutes);
    v_position := v_position + 1;
  end loop;

  return v_validation;
end;
$$;
revoke execute on function public.stamp_appointment_services(uuid, text[]) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Availability: one mixed multi-service interval on the same grid.
-- New array-based definition plus a single-service delegation overload so
-- existing callers and tests keep working unchanged.
-- ---------------------------------------------------------------------------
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
revoke execute on function public.available_slots(text, text[], date) from public;
grant execute on function public.available_slots(text, text[], date) to anon, authenticated;

-- Legacy single-service overload: delegates to the array definition.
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
  v_services text[] := case
    when p_service is null then array[]::text[]
    else array[p_service]
  end;
begin
  return public.available_slots(p_doctor, v_services, p_day);
end;
$$;
revoke execute on function public.available_slots(text, text, date) from public;
grant execute on function public.available_slots(text, text, date) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Staff slot validation (shared by staff slots + create/update). The array
-- form is authoritative; the single-service form delegates.
-- ---------------------------------------------------------------------------
create or replace function public.staff_validate_appointment_slot(
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_exclude_appointment_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_total int;
  v_local timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
  v_ends_at timestamptz;
  v_items jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;
  v_total := (v_validation ->> 'total_duration')::int + (v_validation ->> 'total_buffer')::int;
  v_items := v_validation -> 'items';

  if not exists (select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor) then
    return jsonb_build_object('ok', false, 'code', 'not_published');
  end if;
  if p_start is null or p_start < now() + interval '2 hours' then
    return jsonb_build_object('ok', false, 'code', 'too_soon');
  end if;
  if p_start > now() + interval '30 days' then
    return jsonb_build_object('ok', false, 'code', 'out_of_range');
  end if;

  v_local := p_start at time zone 'Africa/Cairo';
  v_local_date := v_local::date;
  v_local_time := v_local::time;
  if extract(second from v_local_time)::int != 0
     or extract(minute from v_local_time)::int % 15 != 0 then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;

  v_ends_at := p_start + (v_total * interval '1 minute');
  v_dow := extract(dow from v_local_date)::int;
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = p_doctor and exception_date = v_local_date
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed');
  elsif v_exception_kind = 'hours' then
    select exists (
      select 1 from public.schedule_exceptions
       where doctor_slug = p_doctor
         and exception_date = v_local_date
         and kind = 'hours'
         and starts_at_local <= v_local_time
         and ends_at_local >= v_local_time + (v_total * interval '1 minute')
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = p_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and ends_at_local >= v_local_time + (v_total * interval '1 minute')
    ) into v_within_hours;
  end if;
  if not v_within_hours then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  if exists (
    select 1 from public.appointments
     where doctor = p_doctor
       and id is distinct from p_exclude_appointment_id
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'services', v_validation -> 'services',
    'items', v_items,
    -- The appointment-level totals anchor the contiguous reservation.
    'duration_minutes', (v_validation ->> 'total_duration')::int,
    'buffer_minutes', (v_validation ->> 'total_buffer')::int,
    'ends_at', v_ends_at
  );
end;
$$;
revoke execute on function public.staff_validate_appointment_slot(text, text[], timestamptz, uuid) from public, anon;
grant execute on function public.staff_validate_appointment_slot(text, text[], timestamptz, uuid) to authenticated;

create or replace function public.staff_validate_appointment_slot(
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_exclude_appointment_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return public.staff_validate_appointment_slot(
    p_doctor,
    case when p_service is null then array[]::text[] else array[p_service] end,
    p_start,
    p_exclude_appointment_id
  );
end;
$$;
revoke execute on function public.staff_validate_appointment_slot(text, text, timestamptz, uuid) from public, anon;
grant execute on function public.staff_validate_appointment_slot(text, text, timestamptz, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Staff slots RPC: array form authoritative, single-service delegating.
-- ---------------------------------------------------------------------------
create or replace function public.staff_available_slots(
  p_doctor text,
  p_services text[],
  p_day date,
  p_exclude_appointment_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_last_day date := ((now() + interval '30 days') at time zone 'Africa/Cairo')::date;
  v_validation jsonb;
  v_total int;
  v_exception_kind text;
  v_has_hours boolean;
  v_window record;
  v_start_min int;
  v_slot_local timestamp;
  v_slot_start timestamptz;
  v_slots jsonb := '[]'::jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'slots', '[]'::jsonb);
  end if;
  if p_exclude_appointment_id is not null and not exists (
    select 1 from public.appointments
     where id = p_exclude_appointment_id and status = 'confirmed'
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'slots', '[]'::jsonb);
  end if;
  if p_day < v_today or p_day > v_last_day then
    return jsonb_build_object('ok', false, 'code', 'out_of_range', 'slots', '[]'::jsonb);
  end if;
  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'slots', '[]'::jsonb);
  end if;

  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code', 'slots', '[]'::jsonb);
  end if;
  v_total := (v_validation ->> 'total_duration')::int + (v_validation ->> 'total_buffer')::int;

  select exists (select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor)
    into v_has_hours;
  if not v_has_hours then
    return jsonb_build_object('ok', false, 'code', 'not_published', 'slots', '[]'::jsonb);
  end if;
  select kind into v_exception_kind from public.schedule_exceptions
   where doctor_slug = p_doctor and exception_date = p_day limit 1;
  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed', 'slots', '[]'::jsonb);
  end if;

  for v_window in
    select starts_at_local, ends_at_local
      from public.schedule_exceptions
     where v_exception_kind = 'hours'
       and doctor_slug = p_doctor and exception_date = p_day and kind = 'hours'
     union all
     select starts_at_local, ends_at_local
       from public.doctor_weekly_hours
      where v_exception_kind is distinct from 'hours'
        and doctor_slug = p_doctor and weekday = extract(dow from p_day)::int
     order by starts_at_local
  loop
    v_start_min := extract(hour from v_window.starts_at_local)::int * 60
                 + extract(minute from v_window.starts_at_local)::int;
    if extract(second from v_window.starts_at_local)::int > 0 then
      v_start_min := v_start_min + 1;
    end if;
    v_start_min := ((v_start_min + 14) / 15) * 15;
    v_slot_local := p_day::timestamp + make_interval(mins => v_start_min);

    while v_slot_local + (v_total * interval '1 minute')
          <= p_day::timestamp + v_window.ends_at_local loop
      v_slot_start := v_slot_local at time zone 'Africa/Cairo';
      v_validation := public.staff_validate_appointment_slot(
        p_doctor, p_services, v_slot_start, p_exclude_appointment_id
      );
      if coalesce((v_validation ->> 'ok')::boolean, false)
         and not exists (
           select 1
             from jsonb_array_elements(v_slots) as existing(slot)
            where existing.slot ->> 'start' = to_char(v_slot_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
         ) then
        v_slots := v_slots || jsonb_build_object(
          'start', to_char(v_slot_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'label', to_char(v_slot_local::time, 'HH24:MI')
        );
      end if;
      v_slot_local := v_slot_local + interval '15 minutes';
    end loop;
  end loop;

  if jsonb_array_length(v_slots) = 0 then
    return jsonb_build_object('ok', false, 'code', 'no_slots', 'slots', '[]'::jsonb);
  end if;
  return jsonb_build_object('ok', true, 'code', null, 'slots', v_slots);
end;
$$;
revoke execute on function public.staff_available_slots(text, text[], date, uuid) from public, anon;
grant execute on function public.staff_available_slots(text, text[], date, uuid) to authenticated;

create or replace function public.staff_available_slots(
  p_doctor text,
  p_service text,
  p_day date,
  p_exclude_appointment_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return public.staff_available_slots(
    p_doctor,
    case when p_service is null then array[]::text[] else array[p_service] end,
    p_day,
    p_exclude_appointment_id
  );
end;
$$;
revoke execute on function public.staff_available_slots(text, text, date, uuid) from public, anon;
grant execute on function public.staff_available_slots(text, text, date, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Online booking: array form (multi-service) plus delegating legacy overload.
-- The contiguous reservation totals are anchored on the appointment row and
-- the selection is itemized inside the same transaction.
-- ---------------------------------------------------------------------------
create or replace function public.book_appointment(
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_total_duration int;
  v_ends_at timestamptz;
  v_appointment_id uuid;
  v_booking_reference text;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
  v_primary_service text;

  v_norm_phone text;
  v_norm_email text;
  v_matching_count int;
  v_target_patient_id uuid := null;
  v_single_patient record;
  v_cand record;
  v_repeat_conflict boolean := false;
begin
  if length(btrim(coalesce(p_full_name, ''))) < 2 then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;
  if length(btrim(coalesce(p_phone, ''))) < 6 then
    return jsonb_build_object('ok', false, 'code', 'invalid_phone');
  end if;
  if p_email is not null and btrim(p_email) != '' and p_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  -- Issue #27: serialize same-contact online attempts on the normalized
  -- phone BEFORE any read, so two concurrent bookings for the same person
  -- cannot both resolve to (or each create) their own patient record and
  -- both confirm.
  v_norm_phone := public.normalize_phone(p_phone);
  if v_norm_phone <> '' then
    perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);
  end if;

  -- Lock doctor row to serialize reservations for this doctor.
  perform 1 from public.doctors where slug = p_doctor and is_active for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Reusable multi-service validation (active services, explicit durations
  -- AND buffers, all offered by the doctor).
  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;
  v_total_duration := (v_validation ->> 'total_duration')::int
                    + (v_validation ->> 'total_buffer')::int;

  if not exists (
    select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_published');
  end if;

  if p_start < now() + interval '2 hours' then
    return jsonb_build_object('ok', false, 'code', 'too_soon');
  end if;

  if p_start > now() + interval '30 days' then
    return jsonb_build_object('ok', false, 'code', 'out_of_range');
  end if;

  v_local_cairo := p_start at time zone 'Africa/Cairo';
  v_local_date := v_local_cairo::date;
  v_local_time := v_local_cairo::time;

  if extract(second from v_local_time)::int != 0 or
     (extract(minute from v_local_time)::int % 15) != 0 then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;

  -- ONE contiguous interval for the whole visit: Σ durations + Σ buffers.
  v_ends_at := p_start + (v_total_duration * interval '1 minute');

  v_dow := extract(dow from v_local_date)::int;
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = p_doctor and exception_date = v_local_date
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed');
  elsif v_exception_kind = 'hours' then
    select exists (
      select 1 from public.schedule_exceptions
       where doctor_slug = p_doctor
         and exception_date = v_local_date
         and kind = 'hours'
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = p_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  end if;

  if not v_within_hours then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  if exists (
    select 1 from public.appointments
     where doctor = p_doctor
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  -- Keep new records, candidate reviews, itemized services, and the
  -- appointment in one subtransaction so a last-moment scheduling conflict
  -- leaves no orphaned patient data behind.
  begin
    -- Reusable patient record resolution (issue #15/#48): re-checked inside
    -- the phone-serialized transaction.
    select count(*) into v_matching_count
      from public.patient_records
     where public.normalize_phone(phone) = v_norm_phone;

    if v_matching_count = 0 then
      -- No match: create a new patient record.
      insert into public.patient_records (full_name, phone, email)
      values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
      returning id into v_target_patient_id;
    elsif v_matching_count = 1 then
      select id, full_name into v_single_patient
        from public.patient_records
       where public.normalize_phone(phone) = v_norm_phone
       limit 1;

      if lower(btrim(v_single_patient.full_name)) = lower(btrim(p_full_name)) then
        -- Clear same-person match: reuse the existing record.
        v_target_patient_id := v_single_patient.id;
      else
        -- Shared phone, differing identity: separate record plus candidate
        -- review for reception — never auto-merged.
        insert into public.patient_records (full_name, phone, email)
        values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
        returning id into v_target_patient_id;

        insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
        values (v_target_patient_id, v_single_patient.id, 'pending')
        on conflict do nothing;
      end if;
    else
      -- Ambiguous shared phone: separate record plus candidate reviews.
      insert into public.patient_records (full_name, phone, email)
      values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
      returning id into v_target_patient_id;

      for v_cand in
        select id from public.patient_records
         where public.normalize_phone(phone) = v_norm_phone
           and id != v_target_patient_id
      loop
        insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
        values (v_target_patient_id, v_cand.id, 'pending')
        on conflict do nothing;
      end loop;
    end if;

    -- Issue #27: repeat-identity check for online bookings without a
    -- staff-selected record (normalized phone AND equal e-mail; a shared
    -- phone alone never blocks distinct people).
    v_norm_email := lower(nullif(btrim(p_email), ''));
    if v_norm_email is not null then
      perform 1
        from public.appointments a
       where a.status in ('confirmed', 'pending')
         and a.starts_at is not null
         and a.ends_at is not null
         and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
         and public.normalize_phone(a.phone) = v_norm_phone
         and lower(coalesce(a.email, '')) = v_norm_email
         and (a.patient_record_id is null or a.patient_record_id <> v_target_patient_id)
       order by a.id
       for update;
      if found then
        v_repeat_conflict := true;
      end if;
    end if;

    if not v_repeat_conflict then
      -- Primary service = first selected service (legacy single-service
      -- column stays meaningful for older readers).
      v_primary_service := v_validation -> 'items' -> 0 ->> 'service';

      insert into public.appointments (
        full_name, phone, email, service, doctor, appointment_date, appointment_time,
        notes, status, starts_at, duration_minutes, buffer_minutes, patient_record_id
      ) values (
        btrim(p_full_name),
        btrim(p_phone),
        nullif(btrim(p_email), ''),
        v_primary_service,
        p_doctor,
        v_local_date,
        to_char(v_local_cairo, 'HH12:MI AM'),
        nullif(btrim(p_notes), ''),
        'confirmed',
        p_start,
        (v_validation ->> 'total_duration')::int,
        (v_validation ->> 'total_buffer')::int,
        v_target_patient_id
      )
      returning id, booking_reference into v_appointment_id, v_booking_reference;

      -- Itemize the selection inside the same atomic write.
      v_validation := public.stamp_appointment_services(
        v_appointment_id,
        array(select jsonb_array_elements_text(v_validation -> 'services'))
      );
    end if;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  if v_repeat_conflict then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'id', v_appointment_id,
    'booking_reference', v_booking_reference
  );
end;
$$;
revoke execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text) to anon, authenticated;

create or replace function public.book_appointment(
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.book_appointment(
    p_doctor,
    case when p_service is null then array[]::text[] else array[p_service] end,
    p_start, p_full_name, p_phone, p_email, p_notes
  );
end;
$$;
revoke execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Staff creation: array form (multi-service) plus delegating legacy overload.
-- ---------------------------------------------------------------------------
create or replace function public.staff_create_appointment(
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_patient_record_id uuid default null,
  p_full_name text default null,
  p_phone text default null,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_full_name text;
  v_phone text;
  v_email text;
  v_patient_id uuid := p_patient_record_id;
  v_local timestamp;
  v_id uuid;
  v_reference text;
  -- Server-side identity recheck (issue #48).
  v_norm_phone text;
  v_match_count int;
  v_match record;
  v_cand record;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_patient_record_id is not null then
    select full_name, phone, email into v_full_name, v_phone, v_email
      from public.patient_records where id = p_patient_record_id;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'patient_not_found');
    end if;
  else
    v_full_name := btrim(coalesce(p_full_name, ''));
    v_phone := btrim(coalesce(p_phone, ''));
    v_email := nullif(btrim(p_email), '');
    if length(v_full_name) < 2 then return jsonb_build_object('ok', false, 'code', 'invalid_name'); end if;
    if length(v_phone) < 6 then return jsonb_build_object('ok', false, 'code', 'invalid_phone'); end if;
    if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
      return jsonb_build_object('ok', false, 'code', 'invalid_email');
    end if;
  end if;

  -- Use the same identity-before-doctor lock order as public booking. This
  -- serializes typed staff creates for the same patient even when they are
  -- booking different doctors, without introducing a cross-path deadlock.
  v_norm_phone := public.normalize_phone(v_phone);
  perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);

  perform 1 from public.doctors where slug = p_doctor and is_active for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'unavailable'); end if;

  v_validation := public.staff_validate_appointment_slot(p_doctor, p_services, p_start);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;

  v_local := p_start at time zone 'Africa/Cairo';
  begin
    if v_patient_id is null then
      -- Issue #48: explicit selection is the staff's choice when they intend
      -- a record; when creating on typed details, the identity is rechecked
      -- server-side so a repeated attempt for the SAME person (one record,
      -- same normalized phone AND same name) reuses that record instead of
      -- creating a duplicate. A shared phone with a differing name, or
      -- several records on one phone, keeps identities separate and surfaces
      -- candidates for reception review — never auto-merged.
      v_norm_phone := public.normalize_phone(v_phone);
      select count(*) into v_match_count
        from public.patient_records
       where public.normalize_phone(phone) = v_norm_phone;

      if v_match_count = 0 then
        insert into public.patient_records (full_name, phone, email)
        values (v_full_name, v_phone, v_email)
        returning id into v_patient_id;
      elsif v_match_count = 1 then
        select id, full_name into v_match
          from public.patient_records
         where public.normalize_phone(phone) = v_norm_phone
         limit 1;
        if lower(btrim(v_match.full_name)) = lower(btrim(v_full_name)) then
          v_patient_id := v_match.id;
        else
          insert into public.patient_records (full_name, phone, email)
          values (v_full_name, v_phone, v_email)
          returning id into v_patient_id;
          insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
          values (v_patient_id, v_match.id, 'pending')
          on conflict do nothing;
        end if;
      else
        insert into public.patient_records (full_name, phone, email)
        values (v_full_name, v_phone, v_email)
        returning id into v_patient_id;
        for v_cand in
          select id from public.patient_records
           where public.normalize_phone(phone) = v_norm_phone
             and id != v_patient_id
        loop
          insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
          values (v_patient_id, v_cand.id, 'pending')
          on conflict do nothing;
        end loop;
      end if;
    end if;
    insert into public.appointments (
      full_name, phone, email, service, doctor, appointment_date, appointment_time,
      notes, status, starts_at, duration_minutes, buffer_minutes, patient_record_id
    ) values (
      v_full_name, v_phone, v_email,
      v_validation -> 'services' ->> 0,
      p_doctor, v_local::date, to_char(v_local, 'HH12:MI AM'),
      null, 'confirmed', p_start,
      (v_validation ->> 'duration_minutes')::int,
      (v_validation ->> 'buffer_minutes')::int,
      v_patient_id
    ) returning id, booking_reference into v_id, v_reference;

    -- Itemize the selection inside the same atomic write.
    v_validation := public.stamp_appointment_services(
      v_id,
      array(select jsonb_array_elements_text(v_validation -> 'services'))
    );
  exception when exclusion_violation then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end;
  return jsonb_build_object(
    'ok', true,
    'code', null,
    'id', v_id,
    'booking_reference', v_reference
  );
end;
$$;
revoke execute on function public.staff_create_appointment(text, text[], timestamptz, uuid, text, text, text) from public, anon;
grant execute on function public.staff_create_appointment(text, text[], timestamptz, uuid, text, text, text) to authenticated;

create or replace function public.staff_create_appointment(
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_patient_record_id uuid default null,
  p_full_name text default null,
  p_phone text default null,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.staff_create_appointment(
    p_doctor,
    case when p_service is null then array[]::text[] else array[p_service] end,
    p_start, p_patient_record_id, p_full_name, p_phone, p_email
  );
end;
$$;
revoke execute on function public.staff_create_appointment(text, text, timestamptz, uuid, text, text, text) from public, anon;
grant execute on function public.staff_create_appointment(text, text, timestamptz, uuid, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Staff update: array overload (p_services null keeps the current schedule
-- services; a non-empty array re-places the itemized selection after
-- validating the full interval). Legacy single-service overload delegates.
-- ---------------------------------------------------------------------------
create or replace function public.staff_update_appointment(
  p_id uuid,
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.appointments%rowtype;
  v_validation jsonb;
  v_schedule_changed boolean;
  v_services_changed boolean;
  v_current_services text[] := array[]::text[];
  v_effective_services text[] := array[]::text[];
  v_duration int;
  v_buffer int;
  v_end timestamptz;
  v_local timestamp;
  v_full_name text := btrim(coalesce(p_full_name, ''));
  v_phone text := btrim(coalesce(p_phone, ''));
  v_email text := nullif(btrim(p_email), '');
begin
  if not public.is_staff() then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
  if length(v_full_name) < 2 then return jsonb_build_object('ok', false, 'code', 'invalid_name'); end if;
  if length(v_phone) < 6 then return jsonb_build_object('ok', false, 'code', 'invalid_phone'); end if;
  if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  select * into v_old from public.appointments where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_old.status <> 'confirmed' then return jsonb_build_object('ok', false, 'code', 'invalid_status'); end if;

  -- Current itemized selection (empty for un-itemized legacy rows).
  select coalesce(array_agg(i.service order by i.position, i.service), array[]::text[])
    into v_current_services
    from public.appointment_services i
   where i.appointment_id = p_id;

  v_services_changed := coalesce(array_length(p_services, 1), 0) > 0
    and v_current_services is distinct from p_services;

  -- Services the appointment currently carries (itemized selection, or the
  -- legacy single-service column for older rows).
  if coalesce(array_length(v_current_services, 1), 0) > 0 then
    v_effective_services := v_current_services;
  else
    v_effective_services := case
      when v_old.service is null then array[]::text[]
      else array[v_old.service]
    end;
  end if;

  v_schedule_changed := v_old.doctor is distinct from p_doctor
                     or v_services_changed
                     or v_old.starts_at is distinct from p_start;

  if v_schedule_changed then
    perform 1 from public.doctors
     where slug in (v_old.doctor, p_doctor) and is_active
     order by slug for update;
    -- The new full interval must fit the schedule; every carried service
    -- must still be offered by the (possibly new) doctor, and the totals are
    -- re-derived from the services' current configuration so the anchored
    -- row never drifts from its itemized copies.
    v_validation := public.staff_validate_appointment_slot(
      p_doctor,
      case
        when v_services_changed then p_services
        else v_effective_services
      end,
      p_start,
      p_id
    );
    if not coalesce((v_validation ->> 'ok')::boolean, false) then
      return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
    end if;
    v_duration := (v_validation ->> 'duration_minutes')::int;
    v_buffer := (v_validation ->> 'buffer_minutes')::int;
    v_end := (v_validation ->> 'ends_at')::timestamptz;
    v_local := p_start at time zone 'Africa/Cairo';
  else
    -- Contact-detail-only edit: never touch the anchored reservation.
    v_duration := v_old.duration_minutes;
    v_buffer := v_old.buffer_minutes;
    v_end := v_old.ends_at;
    v_local := v_old.starts_at at time zone 'Africa/Cairo';
  end if;

  if v_old.patient_record_id is not null then
    update public.patient_records
       set full_name = v_full_name, phone = v_phone, email = v_email, updated_at = now()
     where id = v_old.patient_record_id;
  end if;

  update public.appointments
     set full_name = v_full_name,
         phone = v_phone,
         email = v_email,
         doctor = case when v_schedule_changed then p_doctor else v_old.doctor end,
         service = case when v_services_changed then p_services[1] else v_old.service end,
         starts_at = case when v_schedule_changed then p_start else v_old.starts_at end,
         ends_at = case when v_schedule_changed then v_end else v_old.ends_at end,
         appointment_date = case when v_schedule_changed then v_local::date else v_old.appointment_date end,
         appointment_time = case when v_schedule_changed then to_char(v_local, 'HH12:MI AM') else v_old.appointment_time end,
         duration_minutes = case when v_schedule_changed then v_duration else v_old.duration_minutes end,
         buffer_minutes = case when v_schedule_changed then v_buffer else v_old.buffer_minutes end
   where id = p_id;

  if v_services_changed then
    -- Re-place the itemized selection under the (possibly new) doctor.
    v_validation := public.stamp_appointment_services(p_id, p_services);
  elsif v_schedule_changed then
    -- Doctor/time-only change: refresh the itemized copies of the carried
    -- services so they stay consistent with the re-derived totals.
    v_validation := public.stamp_appointment_services(p_id, v_effective_services);
  end if;
  return jsonb_build_object('ok', true, 'code', null);
exception when exclusion_violation then
  return jsonb_build_object('ok', false, 'code', 'conflict');
end;
$$;
revoke execute on function public.staff_update_appointment(uuid, text, text[], timestamptz, text, text, text) from public, anon;
grant execute on function public.staff_update_appointment(uuid, text, text[], timestamptz, text, text, text) to authenticated;

create or replace function public.staff_update_appointment(
  p_id uuid,
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_service is null then
    -- Legacy callers always pass a service; a null here means "no service
    -- change", which the array overload expresses with an empty array.
    return public.staff_update_appointment(
      p_id, p_doctor, array[]::text[], p_start, p_full_name, p_phone, p_email
    );
  end if;
  return public.staff_update_appointment(
    p_id, p_doctor, array[p_service], p_start, p_full_name, p_phone, p_email
  );
end;
$$;
revoke execute on function public.staff_update_appointment(uuid, text, text, timestamptz, text, text, text) from public, anon;
grant execute on function public.staff_update_appointment(uuid, text, text, timestamptz, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Readability: appointment views surface the itemized selection, falling back
-- to the legacy single-service column so pre-#47 appointments (and any row
-- without itemized services) remain fully readable.
-- ---------------------------------------------------------------------------
create or replace function public.self_service_get(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_row record;
begin
  v_hash := encode(extensions.digest(btrim(coalesce(p_token, '')), 'sha256'), 'hex');

  select
    a.id,
    a.booking_reference,
    a.doctor as doctor_slug,
    d.name_ar as doctor_name_ar,
    d.name_en as doctor_name_en,
    a.service as service_slug,
    s.name_ar as service_name_ar,
    s.name_en as service_name_en,
    a.starts_at,
    a.status,
    a.full_name,
    -- Itemized selection; legacy rows without itemized services fall back
    -- to the appointment's single-service column (issue #47).
    coalesce((
      select jsonb_agg(
               jsonb_build_object(
                 'service', i.service,
                 'service_l10n', jsonb_build_object('ar', si2.name_ar, 'en', si2.name_en),
                 'duration_minutes', i.duration_minutes,
                 'buffer_minutes', i.buffer_minutes
               ) order by i.position, i.service
             )
        from public.appointment_services i
        left join public.services si2 on si2.slug = i.service
       where i.appointment_id = a.id
    ), jsonb_build_array(
      jsonb_build_object(
        'service', a.service,
        'service_l10n', jsonb_build_object('ar', s.name_ar, 'en', s.name_en),
        'duration_minutes', a.duration_minutes,
        'buffer_minutes', a.buffer_minutes
      )
    )) as services
  into v_row
    from public.appointments a
    join public.appointment_access_tokens t on t.appointment_id = a.id
    left join public.doctors d on d.slug = a.doctor
    left join public.services s on s.slug = a.service
   where t.token_hash = v_hash;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'appointment', null);
  end if;

  -- `editable`: the link can still reschedule (confirmed and not started).
  -- `cancellable`: cancellation additionally requires MORE than 3 hours to
  -- remain; exactly 3 hours or less must already read as unavailable.
  return jsonb_build_object(
    'ok', true,
    'code', null,
    'appointment', jsonb_build_object(
      'id', v_row.id,
      'booking_reference', v_row.booking_reference,
      'status', v_row.status,
      'patient_name', v_row.full_name,
      'doctor_slug', v_row.doctor_slug,
      'services', v_row.services,
      -- Legacy single-service fields stay present for older readers.
      'service_slug', v_row.service_slug,
      'service', coalesce(v_row.service_name_en, v_row.service_slug),
      'service_l10n', jsonb_build_object('ar', v_row.service_name_ar, 'en', v_row.service_name_en),
      'doctor', coalesce(v_row.doctor_name_en, v_row.doctor_slug),
      'doctor_l10n', jsonb_build_object('ar', v_row.doctor_name_ar, 'en', v_row.doctor_name_en),
      'starts_at', to_char(v_row.starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'local_date', (v_row.starts_at at time zone 'Africa/Cairo')::date,
      'local_time', to_char(v_row.starts_at at time zone 'Africa/Cairo', 'HH24:MI'),
      'editable', (v_row.status = 'confirmed' and v_row.starts_at is not null and v_row.starts_at > now()),
      'cancellable', (v_row.status = 'confirmed' and v_row.starts_at is not null and v_row.starts_at > now() + interval '3 hours')
    )
  );
end;
$$;
revoke execute on function public.self_service_get(text) from public;
grant execute on function public.self_service_get(text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Staff roster rows carry the itemized services (legacy fallback preserved;
-- the existing single-service keys are unchanged for older readers).
-- ---------------------------------------------------------------------------
create or replace function public.staff_appointment_roster(
  p_date_from date default null,
  p_date_to date default null,
  p_doctor text default null,
  p_status text default null,
  p_query text default null,
  p_sort text default 'newest',
  p_limit integer default 20,
  p_offset integer default 0,
  p_all_dates boolean default false
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_date_from date;
  v_date_to date;
  v_doctor text := nullif(btrim(coalesce(p_doctor, '')), '');
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
  v_sort text := coalesce(nullif(btrim(coalesce(p_sort, '')), ''), 'newest');
  v_limit int := coalesce(p_limit, 20);
  v_offset int := coalesce(p_offset, 0);
  v_all_dates boolean := coalesce(p_all_dates, false);
  v_search text := btrim(coalesce(p_query, ''));
  v_rows jsonb;
  v_total bigint;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'rows', '[]'::jsonb, 'total', 0);
  end if;

  -- Default date window: today in Africa/Cairo (clinic clock), narrowing to
  -- a single day unless the caller widens either end.
  v_date_from := coalesce(p_date_from, (now() at time zone 'Africa/Cairo')::date);
  v_date_to := coalesce(p_date_to, v_date_from);
  if v_date_from > v_date_to then
    -- Clamp an inverted range so the window stays valid.
    v_date_to := v_date_from;
  end if;

  if v_status is not null
     and v_status not in ('pending', 'confirmed', 'cancelled', 'completed') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status', 'rows', '[]'::jsonb, 'total', 0);
  end if;

  if v_limit < 1 then v_limit := 1; end if;
  if v_limit > 100 then v_limit := 100; end if;
  if v_offset < 0 then v_offset := 0; end if;
  if v_sort not in ('newest', 'oldest') then
    v_sort := 'newest';
  end if;

  with found as (
    select
      jsonb_build_object(
        'id', a.id,
        'booking_reference', a.booking_reference,
        'patient_code', pr.patient_code,
        'patient_record_id', a.patient_record_id,
        'doctor', a.doctor,
        'doctor_l10n', jsonb_build_object('ar', d.name_ar, 'en', d.name_en),
        'services', coalesce((
          select jsonb_agg(
                   jsonb_build_object(
                     'service', i.service,
                     'service_l10n', jsonb_build_object('ar', si.name_ar, 'en', si.name_en),
                     'duration_minutes', i.duration_minutes,
                     'buffer_minutes', i.buffer_minutes
                   ) order by i.position, i.service
                 )
            from public.appointment_services i
            left join public.services si on si.slug = i.service
           where i.appointment_id = a.id
        ), jsonb_build_array(
          jsonb_build_object(
            'service', a.service,
            'service_l10n', jsonb_build_object('ar', s.name_ar, 'en', s.name_en),
            'duration_minutes', a.duration_minutes,
            'buffer_minutes', a.buffer_minutes
          )
        )),
        -- Legacy single-service keys stay present for older readers.
        'service', a.service,
        'service_l10n', jsonb_build_object('ar', s.name_ar, 'en', s.name_en),
        'status', a.status,
        'full_name', a.full_name,
        'phone', a.phone,
        'email', a.email,
        'notes', a.notes,
        'appointment_date', a.appointment_date,
        'appointment_time', a.appointment_time,
        'starts_at', a.starts_at,
        'ends_at', a.ends_at,
        'duration_minutes', a.duration_minutes,
        'buffer_minutes', a.buffer_minutes,
        'needs_reconciliation', a.needs_reconciliation,
        'created_at', a.created_at
      ) as result,
      case
        when v_sort = 'oldest' then coalesce(
          extract(epoch from a.starts_at),
          extract(epoch from (
            a.appointment_date::timestamp
              + (to_timestamp(a.appointment_time, 'HH12:MI AM'))::time
          )),
          extract(epoch from a.created_at)
        )
        else -coalesce(
          extract(epoch from a.starts_at),
          extract(epoch from (
            a.appointment_date::timestamp
              + (to_timestamp(a.appointment_time, 'HH12:MI AM'))::time
          )),
          extract(epoch from a.created_at)
        )
      end as ord,
      a.id as row_id
      from public.appointments a
      left join public.patient_records pr on pr.id = a.patient_record_id
      left join public.doctors d on d.slug = a.doctor
      left join public.services s on s.slug = a.service
      cross join lateral (
        select
          public.normalize_phone(p_query) as norm_phone,
          regexp_replace(btrim(coalesce(p_query, '')), '[%_]', ' ', 'g') as text_query,
          upper(regexp_replace(btrim(coalesce(p_query, '')), '[^A-Za-z0-9]', '', 'g')) as id_query
      ) q
     where (
            v_all_dates
         or a.appointment_date between v_date_from and v_date_to
           )
       and (v_doctor is null or a.doctor = v_doctor)
       and (v_status is null or a.status = v_status)
       and (
            v_search = ''
         or (q.text_query <> '' and a.full_name ilike '%' || q.text_query || '%')
         or (q.text_query <> '' and coalesce(a.email, '') ilike '%' || q.text_query || '%')
         or (q.norm_phone <> '' and public.normalize_phone(a.phone) like '%' || q.norm_phone || '%')
         -- Partial readable Booking ID (issue #26): any contained fragment
         -- of the fixed 8-character reference.
         or (length(q.id_query) between 2 and 8
             and a.booking_reference like '%' || q.id_query || '%')
         -- Partial readable Patient ID (issue #25): prefix (typed "P...") or
         -- an internal fragment, matching the roster-consistent semantics
         -- used by search_patient_records.
         or (length(q.id_query) between 2 and 7
             and q.id_query like 'P%'
             and coalesce(pr.patient_code, '') like q.id_query || '%')
         or (length(q.id_query) between 3 and 7
             and coalesce(pr.patient_code, '') like '%' || q.id_query || '%')
           )
  ),
  matched as (
    -- The exact filtered total: counted BEFORE the page cut, so an offset
    -- past the end still reports how many rows matched.
    select count(*) as total
      from found
  ),
  paged as (
    -- Page AFTER the stable sort: position 0 is the row the UI would show
    -- first, so offset pages ride the same ordering the browser displays.
    select result,
           (row_number() over (order by ord, row_id) - 1) as position
      from found
  )
  select coalesce(jsonb_agg(result order by position), '[]'::jsonb)
       , (select total from matched)
    into v_rows, v_total
    from paged
   where position >= v_offset
     and position < v_offset + v_limit;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'rows', coalesce(v_rows, '[]'::jsonb),
    'total', v_total,
    'date_from', case when v_all_dates then null else v_date_from end,
    'date_to', case when v_all_dates then null else v_date_to end
  );
end;
$$;

revoke execute on function public.staff_appointment_roster(date, date, text, text, text, text, integer, integer, boolean)
  from public, anon;
grant execute on function public.staff_appointment_roster(date, date, text, text, text, text, integer, integer, boolean)
  to authenticated;
