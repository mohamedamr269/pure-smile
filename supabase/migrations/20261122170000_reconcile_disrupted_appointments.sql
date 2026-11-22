-- Issue #209: record every automatic restoration against the administrator
-- whose schedule-exception mutation made the appointment unaffected again.

alter table public.clinic_admin_audit
  drop constraint if exists clinic_admin_audit_action_check;
alter table public.clinic_admin_audit
  add constraint clinic_admin_audit_action_check
  check (action in (
    'doctor.create', 'doctor.update',
    'service.create', 'service.update',
    'doctor_service.create', 'doctor_service.update', 'doctor_service.delete',
    'weekly_hours.create', 'weekly_hours.delete',
    'schedule_exception.set', 'schedule_exception.delete',
    'schedule_exception.disrupt_appointments',
    'schedule_exception.restore_appointments'
  ));

create or replace function public.restore_unaffected_disrupted_appointments(
  p_doctor text,
  p_date date
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_restored integer := 0;
  v_day_start timestamptz := p_date::timestamp at time zone 'Africa/Cairo';
  v_day_end timestamptz := (p_date + 1)::timestamp at time zone 'Africa/Cairo';
begin
  for v_row in
    select a.id
      from public.appointments a
     where a.doctor = p_doctor
       and a.status = 'reschedule_required'
       and a.starts_at < v_day_end and a.ends_at > v_day_start
     order by a.id
     for update
  loop
    -- Do not restore a visit while any other overlapping exception still
    -- makes any part of its full (multi-service) interval unavailable.
    if not public.appointment_has_schedule_disruption(v_row.id) then
      perform set_config('app.schedule_disruption_resolution', 'exception_restore', true);
      update public.appointments
         set status = 'confirmed'
       where id = v_row.id and status = 'reschedule_required';
      if found then
        v_restored := v_restored + 1;
        perform public.admin_record_changes(
          'schedule_exception.restore_appointments', 'appointment', v_row.id::text,
          jsonb_build_array(jsonb_build_object(
            'field', 'status', 'before', 'reschedule_required', 'after', 'confirmed')));
      end if;
    end if;
  end loop;
  return v_restored;
end;
$$;
revoke execute on function public.restore_unaffected_disrupted_appointments(text, date)
  from public, anon, authenticated;

-- Keep legacy administrator integrations safe too. The setter still refuses
-- any change that would newly disrupt a pending/confirmed visit, but harmless
-- edits now reconcile older unresolved visits. Lock appointments before the
-- doctor, matching the preview/confirm and delete paths.
create or replace function public.admin_set_schedule_exception(
  p_doctor text,
  p_date date,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_start text;
  v_end text;
  v_unknown text;
  v_snapshot jsonb;
  v_result jsonb;
  v_restored integer := 0;
  v_day_start timestamptz;
  v_day_end timestamptz;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_doctor is null or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;
  if p_date is null then return jsonb_build_object('ok', false, 'code', 'invalid_date'); end if;
  if p_patch is null or jsonb_typeof(p_patch) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_body');
  end if;
  v_kind := btrim(coalesce(p_patch ->> 'kind', ''));
  v_start := nullif(btrim(coalesce(p_patch ->> 'starts_at_local', '')), '');
  v_end := nullif(btrim(coalesce(p_patch ->> 'ends_at_local', '')), '');
  if v_kind not in ('closed', 'hours') then
    return jsonb_build_object('ok', false, 'code', 'invalid_kind');
  end if;
  if v_kind = 'hours' and (v_start is null or v_end is null
      or not public.admin_is_local_time(v_start) or not public.admin_is_local_time(v_end)
      or v_end <= v_start) then
    return jsonb_build_object('ok', false, 'code', 'invalid_window');
  end if;
  if v_kind = 'closed' and (v_start is not null or v_end is not null) then
    return jsonb_build_object('ok', false, 'code', 'invalid_window');
  end if;
  select k into v_unknown from jsonb_object_keys(p_patch) k
    where k <> all(array['kind','starts_at_local','ends_at_local','reason_ar','reason_en'])
    limit 1;
  if v_unknown is not null then return jsonb_build_object('ok', false, 'code', 'unknown_field'); end if;
  if length(btrim(coalesce(p_patch ->> 'reason_ar', ''))) > 500
     or length(btrim(coalesce(p_patch ->> 'reason_en', ''))) > 500 then
    return jsonb_build_object('ok', false, 'code', 'invalid_reason');
  end if;

  v_day_start := p_date::timestamp at time zone 'Africa/Cairo';
  v_day_end := (p_date + 1)::timestamp at time zone 'Africa/Cairo';
  perform a.id from public.appointments a
   where a.doctor = p_doctor and a.starts_at is not null and a.ends_at is not null
     and a.starts_at < v_day_end and a.ends_at > v_day_start
     and a.status in ('pending', 'confirmed', 'reschedule_required')
   order by a.id for update;
  perform 1 from public.doctors d where d.slug = p_doctor for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;

  v_snapshot := public.admin_schedule_exception_impact_snapshot(
    p_doctor, p_date,
    jsonb_build_object('kind', v_kind, 'starts_at_local', v_start, 'ends_at_local', v_end));
  if jsonb_array_length(v_snapshot -> 'affected') > 0 then
    return jsonb_build_object('ok', false, 'code', 'preview_required',
      'affected_count', jsonb_array_length(v_snapshot -> 'affected'));
  end if;

  v_result := public.admin_set_schedule_exception_unchecked(p_doctor, p_date, p_patch);
  if coalesce((v_result ->> 'ok')::boolean, false) then
    v_restored := public.restore_unaffected_disrupted_appointments(p_doctor, p_date);
  end if;
  return v_result || jsonb_build_object('restored_count', v_restored);
end;
$$;
revoke execute on function public.admin_set_schedule_exception(text, date, jsonb) from public, anon;
grant execute on function public.admin_set_schedule_exception(text, date, jsonb) to authenticated;
