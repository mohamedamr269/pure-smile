-- Use one Cairo-local half-hour grid for public availability, staff workflows,
-- patient booking, and both rescheduling paths. Visit lengths and buffers are
-- unchanged; only valid appointment start times move from :00/:15/:30/:45 to
-- :00/:30.

create or replace function public.is_half_hour_appointment_start(p_start timestamptz)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select p_start is not null
    and extract(second from (p_start at time zone 'Africa/Cairo')) = 0
    and mod(extract(minute from (p_start at time zone 'Africa/Cairo'))::integer, 30) = 0
$$;
revoke execute on function public.is_half_hour_appointment_start(timestamptz)
  from public, anon, authenticated, service_role;

create or replace function public.filter_half_hour_appointment_slots(p_result jsonb)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_slots jsonb;
begin
  if not coalesce((p_result ->> 'ok')::boolean, false) then
    return p_result;
  end if;

  select coalesce(jsonb_agg(slot order by (slot ->> 'start')::timestamptz), '[]'::jsonb)
    into v_slots
    from jsonb_array_elements(coalesce(p_result -> 'slots', '[]'::jsonb)) as slots(slot)
   where public.is_half_hour_appointment_start((slot ->> 'start')::timestamptz);

  if jsonb_array_length(v_slots) = 0 then
    return p_result || jsonb_build_object('ok', false, 'code', 'no_slots', 'slots', v_slots);
  end if;
  return p_result || jsonb_build_object('slots', v_slots);
end;
$$;
revoke execute on function public.filter_half_hour_appointment_slots(jsonb)
  from public, anon, authenticated, service_role;

-- Keep the existing schedule-generation behavior and response shape while
-- filtering the old 15-minute candidates through a single shared rule.
alter function public.available_slots(text, text[], date)
  rename to available_slots_15_minute_legacy;
revoke execute on function public.available_slots_15_minute_legacy(text, text[], date)
  from public, anon, authenticated, service_role;
create function public.available_slots(p_doctor text, p_services text[], p_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  return public.filter_half_hour_appointment_slots(
    public.available_slots_15_minute_legacy(p_doctor, p_services, p_day)
  );
end;
$$;
revoke execute on function public.available_slots(text, text[], date) from public;
grant execute on function public.available_slots(text, text[], date) to anon, authenticated;

alter function public.available_slots(text, text, date)
  rename to available_slots_single_15_minute_legacy;
revoke execute on function public.available_slots_single_15_minute_legacy(text, text, date)
  from public, anon, authenticated, service_role;
create function public.available_slots(p_doctor text, p_service text, p_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  return public.filter_half_hour_appointment_slots(
    public.available_slots_single_15_minute_legacy(p_doctor, p_service, p_day)
  );
end;
$$;
revoke execute on function public.available_slots(text, text, date) from public;
grant execute on function public.available_slots(text, text, date) to anon, authenticated;

-- Staff availability delegates to the shared validator. Guard both surfaces
-- so slots remain aligned even if a later generator starts emitting quarters.
alter function public.staff_validate_appointment_slot(text, text[], timestamptz, uuid)
  rename to staff_validate_slot_15_minute_legacy;
revoke execute on function public.staff_validate_slot_15_minute_legacy(text, text[], timestamptz, uuid)
  from public, anon, authenticated, service_role;
create function public.staff_validate_appointment_slot(
  p_doctor text, p_services text[], p_start timestamptz, p_exclude_appointment_id uuid default null
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_half_hour_appointment_start(p_start) then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;
  return public.staff_validate_slot_15_minute_legacy(
    p_doctor, p_services, p_start, p_exclude_appointment_id
  );
end;
$$;
revoke execute on function public.staff_validate_appointment_slot(text, text[], timestamptz, uuid)
  from public, anon;
grant execute on function public.staff_validate_appointment_slot(text, text[], timestamptz, uuid)
  to authenticated;

alter function public.staff_validate_appointment_slot(text, text, timestamptz, uuid)
  rename to staff_validate_single_slot_15_minute_legacy;
revoke execute on function public.staff_validate_single_slot_15_minute_legacy(text, text, timestamptz, uuid)
  from public, anon, authenticated, service_role;
create function public.staff_validate_appointment_slot(
  p_doctor text, p_service text, p_start timestamptz, p_exclude_appointment_id uuid default null
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_half_hour_appointment_start(p_start) then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;
  return public.staff_validate_single_slot_15_minute_legacy(
    p_doctor, p_service, p_start, p_exclude_appointment_id
  );
end;
$$;
revoke execute on function public.staff_validate_appointment_slot(text, text, timestamptz, uuid)
  from public, anon;
grant execute on function public.staff_validate_appointment_slot(text, text, timestamptz, uuid)
  to authenticated;

alter function public.staff_available_slots(text, text[], date, uuid)
  rename to staff_available_slots_15_minute_legacy;
revoke execute on function public.staff_available_slots_15_minute_legacy(text, text[], date, uuid)
  from public, anon, authenticated, service_role;
create function public.staff_available_slots(
  p_doctor text, p_services text[], p_day date, p_exclude_appointment_id uuid default null
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  return public.filter_half_hour_appointment_slots(
    public.staff_available_slots_15_minute_legacy(
      p_doctor, p_services, p_day, p_exclude_appointment_id
    )
  );
end;
$$;
revoke execute on function public.staff_available_slots(text, text[], date, uuid) from public, anon;
grant execute on function public.staff_available_slots(text, text[], date, uuid) to authenticated;

alter function public.staff_available_slots(text, text, date, uuid)
  rename to staff_available_single_slots_15_minute_legacy;
revoke execute on function public.staff_available_single_slots_15_minute_legacy(text, text, date, uuid)
  from public, anon, authenticated, service_role;
create function public.staff_available_slots(
  p_doctor text, p_service text, p_day date, p_exclude_appointment_id uuid default null
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  return public.filter_half_hour_appointment_slots(
    public.staff_available_single_slots_15_minute_legacy(
      p_doctor, p_service, p_day, p_exclude_appointment_id
    )
  );
end;
$$;
revoke execute on function public.staff_available_slots(text, text, date, uuid) from public, anon;
grant execute on function public.staff_available_slots(text, text, date, uuid) to authenticated;

-- Protect both multi-service and compatibility booking RPCs. The idempotent
-- booking RPC delegates to the multi-service overload and inherits this guard.
alter function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric, numeric)
  rename to book_appointment_15_minute_legacy;
revoke execute on function public.book_appointment_15_minute_legacy(text, text[], timestamptz, text, text, text, text, numeric, numeric)
  from public, anon, authenticated, service_role;
create function public.book_appointment(
  p_doctor text, p_services text[], p_start timestamptz, p_full_name text, p_phone text,
  p_email text default null, p_notes text default null,
  p_total_price_egp numeric default null, p_accepted_deposit_egp numeric default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_half_hour_appointment_start(p_start) then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;
  return public.book_appointment_15_minute_legacy(
    p_doctor, p_services, p_start, p_full_name, p_phone, p_email, p_notes,
    p_total_price_egp, p_accepted_deposit_egp
  );
end;
$$;
revoke execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric, numeric) from public;
grant execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric, numeric)
  to anon, authenticated;

alter function public.book_appointment(text, text, timestamptz, text, text, text, text)
  rename to book_appointment_single_15_minute_legacy;
revoke execute on function public.book_appointment_single_15_minute_legacy(text, text, timestamptz, text, text, text, text)
  from public, anon, authenticated, service_role;
create function public.book_appointment(
  p_doctor text, p_service text, p_start timestamptz, p_full_name text, p_phone text,
  p_email text default null, p_notes text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_half_hour_appointment_start(p_start) then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;
  return public.book_appointment_single_15_minute_legacy(
    p_doctor, p_service, p_start, p_full_name, p_phone, p_email, p_notes
  );
end;
$$;
revoke execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, text)
  to anon, authenticated;

-- Patient self-service rescheduling and schedule-disruption replacement both
-- accept client-selected starts and therefore need the same server guard.
alter function public.self_service_reschedule(text, timestamptz, text)
  rename to self_service_reschedule_15_minute_legacy;
revoke execute on function public.self_service_reschedule_15_minute_legacy(text, timestamptz, text)
  from public, anon, authenticated, service_role;
create function public.self_service_reschedule(
  p_token text, p_start timestamptz, p_session_token text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_half_hour_appointment_start(p_start) then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;
  return public.self_service_reschedule_15_minute_legacy(p_token, p_start, p_session_token);
end;
$$;
revoke execute on function public.self_service_reschedule(text, timestamptz, text) from public;
grant execute on function public.self_service_reschedule(text, timestamptz, text) to anon, authenticated;

alter function public.self_service_accept_disrupted_replacement(text, text, timestamptz, numeric, numeric, text)
  rename to self_service_accept_replacement_15_minute_legacy;
revoke execute on function public.self_service_accept_replacement_15_minute_legacy(text, text, timestamptz, numeric, numeric, text)
  from public, anon, authenticated, service_role;
create function public.self_service_accept_disrupted_replacement(
  p_token text, p_doctor text, p_start timestamptz,
  p_accepted_total_price_egp numeric, p_accepted_deposit_egp numeric,
  p_session_token text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_half_hour_appointment_start(p_start) then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;
  return public.self_service_accept_replacement_15_minute_legacy(
    p_token, p_doctor, p_start, p_accepted_total_price_egp,
    p_accepted_deposit_egp, p_session_token
  );
end;
$$;
revoke execute on function public.self_service_accept_disrupted_replacement(text, text, timestamptz, numeric, numeric, text)
  from public;
grant execute on function public.self_service_accept_disrupted_replacement(text, text, timestamptz, numeric, numeric, text)
  to anon, authenticated;
