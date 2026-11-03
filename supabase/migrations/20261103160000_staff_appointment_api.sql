-- Staff appointment management API RPCs (issue #67).
-- Authenticated staff appointment operations: status update, atomic reschedule
-- re-validating availability and patient overlap, and single-appointment read.
-- The caller's JWT is forwarded to PostgREST; all functions authorize via is_staff().

create or replace function public.staff_update_appointment_status(
  p_id uuid,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_appointment public.appointments%rowtype;
  v_services text[];
  v_validation jsonb;
  v_status text := lower(btrim(coalesce(p_status, '')));
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if v_status not in ('confirmed', 'cancelled', 'completed') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  select * into v_appointment from public.appointments where id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status = v_appointment.status then
    return jsonb_build_object('ok', true, 'code', null);
  end if;

  if v_status = 'cancelled' then
    if v_appointment.status not in ('confirmed', 'pending') then
      return jsonb_build_object('ok', false, 'code', 'invalid_status');
    end if;
    update public.appointments set status = 'cancelled' where id = p_id;
    delete from public.appointment_access_tokens where appointment_id = p_id;
    return jsonb_build_object('ok', true, 'code', null);
  end if;

  if v_status = 'completed' then
    if v_appointment.status not in ('confirmed', 'pending') then
      return jsonb_build_object('ok', false, 'code', 'invalid_status');
    end if;
    update public.appointments set status = 'completed' where id = p_id;
    return jsonb_build_object('ok', true, 'code', null);
  end if;

  if v_status = 'confirmed' then
    if v_appointment.status not in ('pending', 'cancelled') then
      return jsonb_build_object('ok', false, 'code', 'invalid_status');
    end if;
    -- Transitioning back to confirmed: recheck capacity and patient-overlap atomically!
    select coalesce(array_agg(i.service order by i.position, i.service), array[]::text[])
      into v_services
      from public.appointment_services i
     where i.appointment_id = p_id;
    if coalesce(array_length(v_services, 1), 0) = 0 and v_appointment.service is not null then
      v_services := array[v_appointment.service];
    end if;

    perform 1 from public.doctors where slug = v_appointment.doctor and is_active for update;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'unavailable');
    end if;

    v_validation := public.staff_validate_appointment_slot(
      v_appointment.doctor,
      v_services,
      v_appointment.starts_at,
      p_id
    );
    if not coalesce((v_validation ->> 'ok')::boolean, false) then
      return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
    end if;

    begin
      update public.appointments set status = 'confirmed' where id = p_id;
    exception when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
    end;

    return jsonb_build_object('ok', true, 'code', null);
  end if;

  return jsonb_build_object('ok', false, 'code', 'invalid_status');
end;
$$;
revoke execute on function public.staff_update_appointment_status(uuid, text) from public, anon;
grant execute on function public.staff_update_appointment_status(uuid, text) to authenticated;

create or replace function public.staff_reschedule(
  p_id uuid,
  p_start timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_appointment public.appointments%rowtype;
  v_services text[];
  v_validation jsonb;
  v_duration int;
  v_buffer int;
  v_ends_at timestamptz;
  v_local_cairo timestamp;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  select * into v_appointment from public.appointments where id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_appointment.status not in ('confirmed', 'pending', 'cancelled') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  select coalesce(array_agg(i.service order by i.position, i.service), array[]::text[])
    into v_services
    from public.appointment_services i
   where i.appointment_id = p_id;
  if coalesce(array_length(v_services, 1), 0) = 0 and v_appointment.service is not null then
    v_services := array[v_appointment.service];
  end if;

  perform 1 from public.doctors where slug = v_appointment.doctor and is_active for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  v_validation := public.staff_validate_appointment_slot(
    v_appointment.doctor,
    v_services,
    p_start,
    p_id
  );
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;

  v_duration := (v_validation ->> 'duration_minutes')::int;
  v_buffer := (v_validation ->> 'buffer_minutes')::int;
  v_ends_at := (v_validation ->> 'ends_at')::timestamptz;
  v_local_cairo := p_start at time zone 'Africa/Cairo';

  begin
    update public.appointments
       set starts_at = p_start,
           ends_at = v_ends_at,
           duration_minutes = v_duration,
           buffer_minutes = v_buffer,
           appointment_date = v_local_cairo::date,
           appointment_time = to_char(v_local_cairo, 'HH12:MI AM'),
           status = 'confirmed'
     where id = p_id;
  exception when exclusion_violation then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  if coalesce(array_length(v_services, 1), 0) > 0 then
    perform public.stamp_appointment_services(p_id, v_services);
  end if;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.staff_reschedule(uuid, timestamptz) from public, anon;
grant execute on function public.staff_reschedule(uuid, timestamptz) to authenticated;

create or replace function public.staff_cancel_appointment(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  select status into v_status from public.appointments where id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status not in ('confirmed', 'pending') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  update public.appointments set status = 'cancelled' where id = p_id;
  delete from public.appointment_access_tokens where appointment_id = p_id;
  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.staff_cancel_appointment(uuid) from public, anon;
grant execute on function public.staff_cancel_appointment(uuid) to authenticated;
