-- Issue #210: preview the exact bookings affected by an administrator's
-- date-specific schedule exception, then atomically apply only that reviewed
-- set. The preview is an opaque, actor-bound, expiring server-side record.

alter table public.appointments
  drop constraint if exists appointments_status_check;
alter table public.appointments
  add constraint appointments_status_check
  check (status in ('pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed'));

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
    'schedule_exception.disrupt_appointments'
  ));
alter table public.clinic_admin_audit
  drop constraint if exists clinic_admin_audit_entity_type_check;
alter table public.clinic_admin_audit
  add constraint clinic_admin_audit_entity_type_check
  check (entity_type in ('doctor', 'service', 'doctor_service', 'weekly_hours', 'schedule_exception', 'appointment'));

create table public.admin_schedule_exception_previews (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid not null references auth.users(id) on delete cascade,
  doctor_slug text not null references public.doctors(slug) on delete cascade,
  exception_date date not null,
  patch jsonb not null check (jsonb_typeof(patch) = 'object'),
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '15 minutes'),
  consumed_at timestamptz
);
create index admin_schedule_exception_previews_expiry_idx
  on public.admin_schedule_exception_previews (expires_at);
alter table public.admin_schedule_exception_previews enable row level security;
revoke all on table public.admin_schedule_exception_previews from public, anon, authenticated;

-- No authenticated caller may bypass the preview/confirmation RPC boundary.
revoke insert, update, delete on public.schedule_exceptions from anon, authenticated;
alter function public.admin_set_schedule_exception(text, date, jsonb)
  rename to admin_set_schedule_exception_unchecked;
revoke execute on function public.admin_set_schedule_exception_unchecked(text, date, jsonb)
  from public, anon, authenticated;

create or replace function public.admin_schedule_exception_impact_snapshot(
  p_doctor text,
  p_date date,
  p_patch jsonb
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with exception_state as (
    select public.admin_schedule_exception_row(p_doctor, p_date) as existing
  ),
  bounds as (
    select
      (p_date::timestamp at time zone 'Africa/Cairo') as day_start,
      ((p_date + 1)::timestamp at time zone 'Africa/Cairo') as day_end,
      case when p_patch ->> 'kind' = 'hours'
        then (p_date::text || ' ' || (p_patch ->> 'starts_at_local'))::timestamp at time zone 'Africa/Cairo'
      end as open_start,
      case when p_patch ->> 'kind' = 'hours'
        then (p_date::text || ' ' || (p_patch ->> 'ends_at_local'))::timestamp at time zone 'Africa/Cairo'
      end as open_end
  ),
  visits as (
    select a.id, a.booking_reference, a.status, a.full_name, a.starts_at, a.ends_at,
      coalesce((
        select jsonb_agg(jsonb_build_object(
          'service', s.service,
          'duration_minutes', s.duration_minutes,
          'buffer_minutes', s.buffer_minutes
        ) order by s.position, s.service)
        from public.appointment_services s
        where s.appointment_id = a.id
      ), jsonb_build_array(jsonb_build_object(
        'service', a.service,
        'duration_minutes', a.duration_minutes,
        'buffer_minutes', a.buffer_minutes
      ))) as services,
      b.day_start, b.day_end, b.open_start, b.open_end
    from public.appointments a
    cross join bounds b
    where a.doctor = p_doctor
      and a.status in ('pending', 'confirmed')
      and a.starts_at is not null
      and a.ends_at is not null
      and (a.starts_at at time zone 'Africa/Cairo')::date = p_date
      and (
        (p_patch ->> 'kind' = 'closed'
          and a.starts_at < b.day_end
          and a.ends_at > b.day_start)
        or
        (p_patch ->> 'kind' = 'hours'
          and (a.starts_at < b.open_start or a.ends_at > b.open_end))
      )
  )
  select jsonb_build_object(
    'existing_exception', (select existing from exception_state),
    'affected', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', id,
        'booking_reference', booking_reference,
        'status', status,
        'full_name', full_name,
        'starts_at', starts_at,
        'ends_at', ends_at,
        'services', services
      ) order by starts_at, id)
      from visits
    ), '[]'::jsonb)
  );
$$;
revoke execute on function public.admin_schedule_exception_impact_snapshot(text, date, jsonb)
  from public, anon, authenticated;

-- Keep the legacy RPC safe for existing callers and migrations: it may still
-- apply a harmless change when no active booking is affected, but any change
-- that would disrupt a booking must go through the expiring preview flow.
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
begin
  if not public.is_clinic_administrator() then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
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
  if v_kind not in ('closed', 'hours') then return jsonb_build_object('ok', false, 'code', 'invalid_kind'); end if;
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
  -- The impact probe must run under the same doctor serialization boundary as
  -- booking. Without this lock a concurrent booking can commit between the
  -- empty probe and the unchecked apply, escaping the preview requirement.
  perform 1 from public.doctors where slug = p_doctor for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  v_snapshot := public.admin_schedule_exception_impact_snapshot(
    p_doctor, p_date, jsonb_build_object('kind', v_kind, 'starts_at_local', v_start, 'ends_at_local', v_end));
  if jsonb_array_length(v_snapshot -> 'affected') > 0 then
    return jsonb_build_object('ok', false, 'code', 'preview_required',
      'affected_count', jsonb_array_length(v_snapshot -> 'affected'));
  end if;
  return public.admin_set_schedule_exception_unchecked(p_doctor, p_date, p_patch);
end;
$$;
revoke execute on function public.admin_set_schedule_exception(text, date, jsonb) from public, anon;
grant execute on function public.admin_set_schedule_exception(text, date, jsonb) to authenticated;

create or replace function public.admin_prepare_schedule_exception(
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
  v_user uuid := auth.uid();
  v_kind text;
  v_start text;
  v_end text;
  v_reason_ar text;
  v_reason_en text;
  v_snapshot jsonb;
  v_id uuid;
  v_unknown text;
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
  select k into v_unknown from jsonb_object_keys(p_patch) k
    where k <> all(array['kind','starts_at_local','ends_at_local','reason_ar','reason_en'])
    limit 1;
  if v_unknown is not null then return jsonb_build_object('ok', false, 'code', 'unknown_field'); end if;
  v_kind := btrim(coalesce(p_patch ->> 'kind', ''));
  if v_kind not in ('closed', 'hours') then return jsonb_build_object('ok', false, 'code', 'invalid_kind'); end if;
  v_start := nullif(btrim(coalesce(p_patch ->> 'starts_at_local', '')), '');
  v_end := nullif(btrim(coalesce(p_patch ->> 'ends_at_local', '')), '');
  if v_kind = 'closed' and (v_start is not null or v_end is not null) then
    return jsonb_build_object('ok', false, 'code', 'invalid_window');
  end if;
  if v_kind = 'hours' and (v_start is null or v_end is null
      or not public.admin_is_local_time(v_start) or not public.admin_is_local_time(v_end)
      or v_end <= v_start) then
    return jsonb_build_object('ok', false, 'code', 'invalid_window');
  end if;
  v_reason_ar := btrim(coalesce(p_patch ->> 'reason_ar', ''));
  v_reason_en := btrim(coalesce(p_patch ->> 'reason_en', ''));
  if length(v_reason_ar) > 500 or length(v_reason_en) > 500 then
    return jsonb_build_object('ok', false, 'code', 'invalid_reason');
  end if;
  if not exists (select 1 from public.doctors where slug = p_doctor) then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  v_snapshot := public.admin_schedule_exception_impact_snapshot(
    p_doctor, p_date,
    jsonb_build_object('kind', v_kind, 'starts_at_local', v_start, 'ends_at_local', v_end));
  insert into public.admin_schedule_exception_previews
    (actor_user_id, doctor_slug, exception_date, patch, snapshot)
  values (v_user, p_doctor, p_date,
    jsonb_build_object('kind', v_kind, 'starts_at_local', v_start, 'ends_at_local', v_end,
      'reason_ar', v_reason_ar, 'reason_en', v_reason_en),
    v_snapshot)
  returning id into v_id;
  return jsonb_build_object('ok', true, 'code', null, 'preview_id', v_id,
    'expires_at', now() + interval '15 minutes',
    'affected', v_snapshot -> 'affected');
end;
$$;
revoke execute on function public.admin_prepare_schedule_exception(text, date, jsonb)
  from public, anon;
grant execute on function public.admin_prepare_schedule_exception(text, date, jsonb)
  to authenticated;

create or replace function public.admin_confirm_schedule_exception(
  p_doctor text,
  p_date date,
  p_preview_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_preview public.admin_schedule_exception_previews%rowtype;
  v_current jsonb;
  v_fresh_id uuid;
  v_item jsonb;
  v_before jsonb;
  v_after jsonb;
  v_changes jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_doctor is null or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;
  if p_date is null then return jsonb_build_object('ok', false, 'code', 'invalid_date'); end if;
  if p_preview_id is null then return jsonb_build_object('ok', false, 'code', 'invalid_preview'); end if;
  select * into v_preview from public.admin_schedule_exception_previews
    where id = p_preview_id and actor_user_id = v_user
      and doctor_slug = p_doctor and exception_date = p_date
    for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'preview_not_found'); end if;
  if v_preview.consumed_at is not null then return jsonb_build_object('ok', false, 'code', 'preview_used'); end if;
  if v_preview.expires_at <= now() then return jsonb_build_object('ok', false, 'code', 'preview_expired'); end if;

  -- Canonical lock order for operations on EXISTING appointments: the
  -- affected appointment rows first (ordered by id), then the doctor row.
  -- Every staff path that rewrites an existing appointment
  -- (staff_update_appointment, staff_update_appointment_status,
  -- staff_reschedule, self_service_cancel, self_service_reschedule) takes the
  -- appointment row first, so this order cannot form a cycle with them.
  -- Booking/staff_create take the doctor row first but only INSERT a new row
  -- and never lock existing appointments; the doctor lock is still held
  -- across the snapshot recompute, so a concurrent booking either commits
  -- before this transaction (and appears as a stale preview) or waits until
  -- after the exception is committed (and is rejected by the booking gate).
  -- Recompute only after both locks are held.
  perform a.id from public.appointments a
    where a.doctor = v_preview.doctor_slug
      and (a.starts_at at time zone 'Africa/Cairo')::date = v_preview.exception_date
      and a.status in ('pending', 'confirmed')
    order by a.id
    for update;
  perform 1 from public.doctors d where d.slug = v_preview.doctor_slug for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;

  v_current := public.admin_schedule_exception_impact_snapshot(
    v_preview.doctor_slug, v_preview.exception_date, v_preview.patch);
  if v_current is distinct from v_preview.snapshot then
    update public.admin_schedule_exception_previews
       set consumed_at = now()
     where id = p_preview_id;
    insert into public.admin_schedule_exception_previews
      (actor_user_id, doctor_slug, exception_date, patch, snapshot)
    values (v_user, v_preview.doctor_slug, v_preview.exception_date, v_preview.patch, v_current)
    returning id into v_fresh_id;
    return jsonb_build_object('ok', false, 'code', 'stale_preview',
      'preview_id', v_fresh_id, 'expires_at', now() + interval '15 minutes',
      'affected', v_current -> 'affected');
  end if;

  v_before := public.admin_schedule_exception_row(v_preview.doctor_slug, v_preview.exception_date);
  insert into public.schedule_exceptions
    (doctor_slug, exception_date, kind, starts_at_local, ends_at_local, reason_ar, reason_en)
  values (v_preview.doctor_slug, v_preview.exception_date,
    v_preview.patch ->> 'kind',
    nullif(v_preview.patch ->> 'starts_at_local', '')::time,
    nullif(v_preview.patch ->> 'ends_at_local', '')::time,
    v_preview.patch ->> 'reason_ar', v_preview.patch ->> 'reason_en')
  on conflict (doctor_slug, exception_date) do update set
    kind = excluded.kind,
    starts_at_local = excluded.starts_at_local,
    ends_at_local = excluded.ends_at_local,
    reason_ar = excluded.reason_ar,
    reason_en = excluded.reason_en;
  v_after := public.admin_schedule_exception_row(v_preview.doctor_slug, v_preview.exception_date);
  v_changes := public.admin_field_changes(v_before, v_after,
    array['kind','starts_at_local','ends_at_local','reason_ar','reason_en']);
  if jsonb_array_length(v_changes) > 0 then
    perform public.admin_record_changes('schedule_exception.set', 'schedule_exception',
      v_preview.doctor_slug || '/' || v_preview.exception_date::text, v_changes);
  end if;

  for v_item in select value from jsonb_array_elements(v_current -> 'affected')
  loop
    update public.appointments set status = 'reschedule_required'
      where id = (v_item ->> 'id')::uuid and status in ('pending', 'confirmed');
    if found then
      perform public.admin_record_changes(
        'schedule_exception.disrupt_appointments', 'appointment',
        v_item ->> 'id',
        jsonb_build_array(jsonb_build_object(
          'field', 'status', 'before', v_item -> 'status', 'after', '"reschedule_required"'::jsonb)));
    end if;
  end loop;
  update public.admin_schedule_exception_previews set consumed_at = now() where id = p_preview_id;
  return jsonb_build_object('ok', true, 'code', null, 'exception', v_after,
    'affected_count', jsonb_array_length(v_current -> 'affected'));
end;
$$;
revoke execute on function public.admin_confirm_schedule_exception(text, date, uuid) from public, anon;
grant execute on function public.admin_confirm_schedule_exception(text, date, uuid) to authenticated;

-- Prune consumed/expired previews opportunistically; they contain only
-- minimal staff-visible appointment data and are useless after 15 minutes.
delete from public.admin_schedule_exception_previews
 where expires_at < now() - interval '1 day' or consumed_at < now() - interval '1 day';


-- Patients may use the existing secure self-service link/session to resolve a
-- disruption. Their reschedule-required appointment can be moved or cancelled
-- immediately; ordinary confirmed cancellation keeps its 3-hour cutoff.

create or replace function public.self_service_get(p_token text, p_session_token text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_appointment_id uuid;
  v_row record;
begin
  -- Stale sessions expire on any call (no cron), the confirm RPC's own
  -- discipline applied to the consuming side.
  delete from public.appointment_sessions
   where expires_at < now();

  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');

  if p_session_token is not null then
    select a.id into v_appointment_id
      from public.appointments a
      join public.appointment_sessions ss on ss.appointment_id = a.id
     where ss.token_hash = v_hash
       and ss.expires_at > now()
     limit 1;
  else
    select a.id into v_appointment_id
      from public.appointments a
      join public.appointment_access_tokens t on t.appointment_id = a.id
     where t.token_hash = v_hash
     limit 1;
  end if;

  if v_appointment_id is null then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'appointment', null);
  end if;

  -- Sliding session (issue #132): a successful session lookup is a use —
  -- pay the inactivity window back in full. The link-token branch never
  -- touches the session row.
  if p_session_token is not null then
    update public.appointment_sessions
       set expires_at = now() + interval '15 minutes'
     where token_hash = v_hash;
  end if;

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
    a.total_price_egp,
    -- Itemized selection; legacy rows without itemized services fall back
    -- to the appointment's single-service column (issue #47).
    coalesce((
      select jsonb_agg(
               jsonb_build_object(
                 'service', i.service,
                 'service_l10n', jsonb_build_object('ar', si2.name_ar, 'en', si2.name_en),
                 'duration_minutes', i.duration_minutes,
                 'buffer_minutes', i.buffer_minutes,
                 'price_egp', i.price_egp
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
        'buffer_minutes', a.buffer_minutes,
        'price_egp', null::numeric
      )
    )) as services
  into v_row
    from public.appointments a
    left join public.doctors d on d.slug = a.doctor
    left join public.services s on s.slug = a.service
   where a.id = v_appointment_id;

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
      'total_price_egp', v_row.total_price_egp,
      'editable', (v_row.status in ('confirmed', 'reschedule_required') and v_row.starts_at is not null and v_row.starts_at > now()),
      'cancellable', (v_row.starts_at is not null and (
        v_row.status = 'reschedule_required'
        or (v_row.status = 'confirmed' and v_row.starts_at > now() + interval '3 hours')
      ))
    )
  );
end;
$$;
revoke execute on function public.self_service_get(text, text) from public;
grant execute on function public.self_service_get(text, text) to anon, authenticated;

create or replace function public.self_service_cancel(p_token text, p_session_token text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_id uuid;
  v_status text;
  v_starts_at timestamptz;
begin
  delete from public.appointment_sessions
   where expires_at < now();

  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');

  -- Row lock serializes concurrent self-service calls for one appointment
  -- (cancel vs cancel, cancel vs reschedule): the winner commits first and
  -- this transaction always re-reads its committed result before acting.
  if p_session_token is not null then
    select a.id, a.status, a.starts_at
      into v_id, v_status, v_starts_at
      from public.appointments a
      join public.appointment_sessions ss on ss.appointment_id = a.id
     where ss.token_hash = v_hash
       and ss.expires_at > now()
     for update of a;
  else
    select a.id, a.status, a.starts_at
      into v_id, v_status, v_starts_at
      from public.appointments a
      join public.appointment_access_tokens t on t.appointment_id = a.id
     where t.token_hash = v_hash
      for update of a;
  end if;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status not in ('confirmed', 'reschedule_required') then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Issue #33: cancel only while MORE than 3 hours remain; exactly 3 hours
  -- (or anything less) is rejected server-side. An unanchored appointment
  -- (no starts_at, e.g. a legacy row) cannot prove the window, so it fails
  -- closed here and the patient is directed to the clinic.
  if v_starts_at is null or (v_status = 'confirmed' and v_starts_at <= now() + interval '3 hours') then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;

  -- The change-event trigger records the credential the patient used, so
  -- the clinic's n8n workflow learns about session-driven changes too
  -- (transaction-local; a rollback discards it).
  if p_session_token is not null then
    perform set_config('app.change_authorization_hash', v_hash, true);
  end if;

  -- Status guarded at write time: even if the state changed while this call
  -- was waiting a commit (staff panel or a racing self-service call), a
  -- non-confirmed visit is never cancelled again.
  update public.appointments
     set status = 'cancelled'
   where id = v_id
     and status in ('confirmed', 'reschedule_required');
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Cancellation is terminal: drop the token rows so the e-mailed link
  -- becomes single-use and can no longer probe appointment state. This is
  -- credential-independent (issue #125): a session-driven cancellation
  -- kills the link exactly as a link-driven one does.
  delete from public.appointment_access_tokens
   where appointment_id = v_id;

  -- Issue #132: terminal for the session as well — the session rows die
  -- with the link rows, so no residual power survives to poll a dead
  -- booking (with sliding refresh such a residual would never stop
  -- renewing itself while polled).
  delete from public.appointment_sessions
   where appointment_id = v_id;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_cancel(text, text) from public;
grant execute on function public.self_service_cancel(text, text) to anon, authenticated;

create or replace function public.self_service_reschedule(
  p_token text,
  p_start timestamptz,
  p_session_token text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_id uuid;
  v_doctor text;
  v_service text;
  v_status text;
  v_old_starts_at timestamptz;
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_ends_at timestamptz;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_start_min int;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
begin
  delete from public.appointment_sessions
   where expires_at < now();

  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');

  if p_session_token is not null then
    select a.id into v_id
      from public.appointments a
      join public.appointment_sessions ss on ss.appointment_id = a.id
     where ss.token_hash = v_hash
       and ss.expires_at > now();
  else
    select a.id into v_id
      from public.appointments a
      join public.appointment_access_tokens t on t.appointment_id = a.id
     where t.token_hash = v_hash;
  end if;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  -- The change-event trigger records the credential the patient used, so
  -- the clinic's n8n workflow learns about session-driven changes too.
  if p_session_token is not null then
    perform set_config('app.change_authorization_hash', v_hash, true);
  end if;

  -- Canonical lock order for operations on an EXISTING appointment: the
  -- appointment row first, then the doctor row. This matches every staff
  -- path that rewrites an existing appointment and the administrator
  -- confirmation path; booking/staff_create take the doctor row first but
  -- only INSERT a new row and never lock existing appointments, so they
  -- cannot form a cycle with this order.
  select a.doctor, a.service, a.status, a.starts_at, a.duration_minutes, a.buffer_minutes
    into v_doctor, v_service, v_status, v_old_starts_at, v_duration, v_buffer
    from public.appointments a
   where a.id = v_id
     for update of a;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status not in ('confirmed', 'reschedule_required') then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Issue #33 keeps rescheduling open until the visit itself starts: the
  -- three-hour cancellation cutoff must NOT apply here. A started/past
  -- appointment can no longer be moved by the patient link, and an
  -- unanchored appointment (no starts_at) cannot prove the window, so it
  -- fails closed too (staff assistance is the only path for those rows).
  if v_old_starts_at is null or v_old_starts_at <= now() then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;

  -- No assumed duration/buffer: only rows anchored with explicit values can
  -- be moved (never shrink a reservation by inventing a default).
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'not_configured');
  end if;

  -- Serialize concurrent changes for the same doctor (patient and staff
  -- reschedules/bookings share this lock): the new interval is reserved
  -- against the exclusion constraint while the old interval is only released
  -- by this same atomic UPDATE, so no other confirmed visit can take either
  -- slot in between.
  perform 1 from public.doctors where slug = v_doctor for update;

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

  v_total_duration := v_duration + v_buffer;
  v_ends_at := p_start + (v_total_duration * interval '1 minute');

  -- Bounded visit fit (security audit #97): the token holder may call this
  -- RPC directly with any span; a wrapped 24:00-crossing end used to defeat
  -- the window comparison below (e.g. 20:00 + 300 min → 01:00). Compare in
  -- integer minutes of day and refuse wrapped spans — the available_slots
  -- hotfix technique (20261027101500).
  v_start_min := extract(hour from v_local_time)::int * 60
               + extract(minute from v_local_time)::int;
  if v_start_min + v_total_duration > 1440 then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  v_dow := extract(dow from v_local_date)::int;
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = v_doctor and exception_date = v_local_date
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed');
  elsif v_exception_kind = 'hours' then
    select exists (
      select 1 from public.schedule_exceptions
       where doctor_slug = v_doctor
         and exception_date = v_local_date
         and kind = 'hours'
         and starts_at_local <= v_local_time
         and (extract(hour from ends_at_local)::int * 60
              + extract(minute from ends_at_local)::int)
             >= v_start_min + v_total_duration
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = v_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and (extract(hour from ends_at_local)::int * 60
              + extract(minute from ends_at_local)::int)
             >= v_start_min + v_total_duration
    ) into v_within_hours;
  end if;

  if not v_within_hours then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  if exists (
    select 1 from public.appointments
     where doctor = v_doctor
       and id != v_id
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  -- Status guarded at write time: a visit that stopped being confirmed
  -- between validation and reservation is left untouched, and the patient
  -- gets the standard retired-state error instead of a ghost move.
  -- The reschedule counter added by 20261109120000 (issue #94) is preserved:
  -- the bounded-fit recreation changes only the within-hours gate.
  begin
    update public.appointments
       set starts_at = p_start,
           appointment_date = v_local_date,
           appointment_time = to_char(v_local_cairo, 'HH12:MI AM'),
           status = 'confirmed',
           reschedule_count = coalesce(reschedule_count, 0) + 1
     where id = v_id
       and status in ('confirmed', 'reschedule_required');
    if not found then
      return jsonb_build_object('ok', false, 'code', 'unavailable');
    end if;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  -- Sliding session (issue #132): the move succeeded, so the session's
  -- inactivity window is paid back in full. The link-token branch never
  -- touches the session row.
  if p_session_token is not null then
    update public.appointment_sessions
       set expires_at = now() + interval '15 minutes'
     where token_hash = v_hash;
  end if;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_reschedule(text, timestamptz, text) from public;
grant execute on function public.self_service_reschedule(text, timestamptz, text) to anon, authenticated;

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

  if v_appointment.status not in ('confirmed', 'pending', 'cancelled', 'reschedule_required') then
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
           status = 'confirmed',
           reschedule_count = coalesce(reschedule_count, 0) + 1
     where id = p_id;
  exception when exclusion_violation then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  if coalesce(array_length(v_services, 1), 0) > 0 then
    -- No catalog lock needed (issue #85): the preserve variant carries the
    -- committed snapshots verbatim and reads no effective prices.
    perform public.stamp_appointment_services(p_id, v_services, false);
  end if;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.staff_reschedule(uuid, timestamptz) from public, anon;
grant execute on function public.staff_reschedule(uuid, timestamptz) to authenticated;



-- Include the new staff-visible status in the existing secured roster and dashboard RPCs.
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

  v_date_from := coalesce(p_date_from, (now() at time zone 'Africa/Cairo')::date);
  v_date_to := coalesce(p_date_to, v_date_from);
  if v_date_from > v_date_to then
    v_date_to := v_date_from;
  end if;

  if v_status is not null
     and v_status not in ('pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed') then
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
                     'buffer_minutes', i.buffer_minutes,
                     'price_egp', i.price_egp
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
            'buffer_minutes', a.buffer_minutes,
            'price_egp', null::numeric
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
        'total_price_egp', a.total_price_egp,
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
         or (length(q.id_query) between 2 and 8
             and a.booking_reference like '%' || q.id_query || '%')
         or (length(q.id_query) between 2 and 7
             and q.id_query like 'P%'
             and coalesce(pr.patient_code, '') like q.id_query || '%')
         or (length(q.id_query) between 3 and 7
             and coalesce(pr.patient_code, '') like '%' || q.id_query || '%')
           )
  ),
  matched as (
    select count(*) as total
      from found
  ),
  paged as (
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
        'pending', 0, 'confirmed', 0, 'reschedule_required', 0, 'cancelled', 0, 'completed', 0
      )
    ),
    'doctor_workload', '[]'::jsonb,
    'patient_activity', jsonb_build_object(
      'new_patients', 0,
      'returning_patients', 0,
      'per_day', '[]'::jsonb
    ),
    'kpi_strip', jsonb_build_object(
      'attendance', jsonb_build_object(
        'completed', 0,
        'resolved_visits', 0,
        'visits_requiring_followup', 0,
        'pre_visit_cancellations', 0
      ),
      'scheduling', jsonb_build_object(
        'pending_confirmations', 0,
        'rescheduled_visits', 0
      ),
      'retention', jsonb_build_object(
        'rebooking_anchors', 0,
        'rebooked_30', 0
      )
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
  v_kpi_strip jsonb;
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
     and v_status not in ('pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed') then
    return v_denied || jsonb_build_object('code', 'invalid_status');
  end if;

  with filtered as (
    select
      a.id,
      a.doctor,
      a.status,
      a.appointment_date,
      a.reschedule_count,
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
        and status in ('pending', 'confirmed', 'reschedule_required')),
    (select count(distinct patient_key) from filtered),
    jsonb_build_object(
      'pending', (select count(*) from filtered where status = 'pending'),
      'confirmed', (select count(*) from filtered where status = 'confirmed'),
      'reschedule_required', (select count(*) from filtered where status = 'reschedule_required'),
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
    ),
    (
      -- Issue #94: the non-financial KPI strip. Attendance pointers keep the
      -- resolved-denominator semantics of the administrator KPI seam; the
      -- retention anchors scan completed visits beyond the filtered window
      -- for later rebookings. No monetary fields exist anywhere in here.
      jsonb_build_object(
        'attendance', jsonb_build_object(
          'completed', (select count(*) from filtered where status = 'completed'),
          'resolved_visits', (select count(*) from filtered
            where status = 'completed'
              or (status = 'cancelled' and appointment_date <= v_today)),
          'visits_requiring_followup', (select count(*) from filtered
            where status = 'cancelled' and appointment_date <= v_today),
          'pre_visit_cancellations', (select count(*) from filtered
            where status = 'cancelled' and appointment_date > v_today)
        ),
        'scheduling', jsonb_build_object(
          'pending_confirmations', (select count(*) from filtered
            where status = 'pending'),
          'rescheduled_visits', (select count(*) from filtered
            where reschedule_count > 0)
        ),
        'retention', jsonb_build_object(
          'rebooking_anchors', (select count(distinct patient_key) from filtered
            where status = 'completed' and patient_key is not null),
          'rebooked_30', (select count(distinct f.patient_key) from filtered f
            where f.status = 'completed' and f.patient_key is not null
              and exists (
                select 1 from public.appointments a2
                where a2.status = 'completed'
                  and coalesce(a2.patient_record_id::text, a2.phone) = f.patient_key
                  and a2.appointment_date > f.appointment_date
                  and a2.appointment_date <= f.appointment_date + 30
              ))
        )
      )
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
    v_activity_per_day,
    v_kpi_strip;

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
    ),
    'kpi_strip', v_kpi_strip
  );
end;
$$;

create or replace function public.admin_kpi_analytics(
  p_from_date date default null,
  p_to_date date default null,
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
  v_doctor text := nullif(btrim(coalesce(p_doctor, '')), '');
  v_service text := nullif(btrim(coalesce(p_service, '')), '');
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_attendance jsonb;
  v_retention jsonb;
  v_utilization jsonb;
  v_money jsonb;
  v_operations jsonb;
  v_new_patients int;
  v_returning_patients int;
  v_anchor_count int;
  v_rebook_30 int;
  v_rebook_90 int;
  v_wl_created int;
  v_wl_booked int;
  v_wl_waiting int;
  v_snap_total float8;
  v_snap_priced int;
  v_snap_unpriced int;
  v_avg_sum float8;
  v_avg_count int;
  v_ledger_revenue float8;
  v_ledger_expenses float8;
  v_lead_total float8;
  v_lead_count int;
  v_resched_total int;
  v_resched_visits int;
  v_busiest_weekday jsonb;
  v_busiest_hour jsonb;
  v_note_pending int;
  v_note_sending int;
  v_note_sent int;
  v_note_cancelled int;
  v_note_failed int;
begin
  -- Fail closed: this seam belongs to the clinic administrator only (issue
  -- #87 boundary). The grant boundary below refuses non-authenticated
  -- callers outright, and this check re-verifies the role server-side on
  -- every call.
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_from_date is null or p_to_date is null or p_from_date > p_to_date then
    return jsonb_build_object('ok', false, 'code', 'invalid_date_range');
  end if;

  if v_status is not null
     and v_status not in ('pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  -- =========================================================================
  -- Attendance: resolved denominator + pre-visit cancellations.
  -- =========================================================================
  with f as (
    select a.id, a.doctor, a.status, a.appointment_date
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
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
  )
  select jsonb_build_object(
    'counts', jsonb_build_object(
      'pending', (count(*) filter (where f.status = 'pending'))::int,
      'confirmed', (count(*) filter (where f.status = 'confirmed'))::int,
      'reschedule_required', (count(*) filter (where f.status = 'reschedule_required'))::int,
      'cancelled', (count(*) filter (where f.status = 'cancelled'))::int,
      'completed', (count(*) filter (where f.status = 'completed'))::int
    ),
    'resolved_visits',
      (count(*) filter (where f.status = 'completed'
        or (f.status = 'cancelled' and f.appointment_date <= v_today)))::int,
    'pre_visit_cancellations',
      (count(*) filter (where f.status = 'cancelled'
        and f.appointment_date > v_today))::int,
    'no_show',
      (count(*) filter (where f.status = 'cancelled'
        and f.appointment_date <= v_today))::int,
    'attendance_rate',
      case when (count(*) filter (where f.status = 'completed'
               or (f.status = 'cancelled' and f.appointment_date <= v_today))) > 0
        then round(
          (count(*) filter (where f.status = 'completed'))::numeric
          / (count(*) filter (where f.status = 'completed'
            or (f.status = 'cancelled' and f.appointment_date <= v_today)))::numeric,
          4)::double precision
        else null end,
    'no_show_rate',
      case when (count(*) filter (where f.status = 'completed'
               or (f.status = 'cancelled' and f.appointment_date <= v_today))) > 0
        then round(
          (count(*) filter (where f.status = 'cancelled'
            and f.appointment_date <= v_today))::numeric
          / (count(*) filter (where f.status = 'completed'
            or (f.status = 'cancelled' and f.appointment_date <= v_today)))::numeric,
          4)::double precision
        else null end,
    'per_doctor', coalesce((
      select jsonb_agg(jsonb_build_object(
          'doctor_slug', p.doctor_slug,
          'doctor_name_ar', p.name_ar,
          'doctor_name_en', p.name_en,
          'completed', p.completed,
          'no_show', p.no_show,
          'resolved_visits', p.completed + p.no_show,
          'attendance_rate',
            case when p.completed + p.no_show > 0
              then round(p.completed::numeric
                / (p.completed + p.no_show)::numeric, 4)::double precision
              else null end
        ) order by p.doctor_slug)
      from (
        select d.slug as doctor_slug, d.name_ar, d.name_en,
          (count(f2.id) filter (where f2.status = 'completed'))::int as completed,
          (count(f2.id) filter (where f2.status = 'cancelled'
            and f2.appointment_date <= v_today))::int as no_show
        from public.doctors d
        join f f2 on f2.doctor = d.slug
        group by d.slug, d.name_ar, d.name_en
      ) p
    ), '[]'::jsonb)
  )
  into v_attendance
  from f;

  -- =========================================================================
  -- Retention: new/returning, rebooking anchors, waitlist conversion.
  -- =========================================================================
  with window_keys as (
    select distinct coalesce(f.patient_record_id::text, f.phone) as patient_key
    from public.appointments f
    where coalesce(f.patient_record_id::text, f.phone) is not null
      and f.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or f.doctor = v_doctor)
      and (v_status is null or f.status = v_status)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = f.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = f.id
          )
          and f.service = v_service
        )
      )
  ),
  first_ever as (
    -- The patient's first visit ever, over the full history (any status),
    -- so "returning" reflects real prior encounters.
    select coalesce(a.patient_record_id::text, a.phone) as patient_key,
           min(a.appointment_date) as first_date
    from public.appointments a
    where coalesce(a.patient_record_id::text, a.phone) is not null
    group by 1
  )
  select
    (select count(*)
      from window_keys wk
      join first_ever fe on fe.patient_key = wk.patient_key
      where fe.first_date between p_from_date and p_to_date)::int,
    (select count(*)
      from window_keys wk
      join first_ever fe on fe.patient_key = wk.patient_key
      where fe.first_date < p_from_date)::int
  into v_new_patients, v_returning_patients;

  with anchor as (
    select distinct coalesce(f.patient_record_id::text, f.phone) as patient_key,
           f.appointment_date as anchor_date
    from public.appointments f
    where f.status = 'completed'
      and coalesce(f.patient_record_id::text, f.phone) is not null
      and f.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or f.doctor = v_doctor)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = f.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = f.id
          )
          and f.service = v_service
        )
      )
  )
  select
    (select count(distinct an.patient_key) from anchor an)::int,
    (select count(distinct an.patient_key)
      from anchor an
      where exists (
        select 1 from public.appointments a2
        where a2.status = 'completed'
          and coalesce(a2.patient_record_id::text, a2.phone) = an.patient_key
          and exists (
            select 1 from anchor b
            where b.patient_key = an.patient_key
              and a2.appointment_date > b.anchor_date
              and a2.appointment_date <= b.anchor_date + 30
          )
      ))::int,
    (select count(distinct an.patient_key)
      from anchor an
      where exists (
        select 1 from public.appointments a2
        where a2.status = 'completed'
          and coalesce(a2.patient_record_id::text, a2.phone) = an.patient_key
          and exists (
            select 1 from anchor b
            where b.patient_key = an.patient_key
              and a2.appointment_date > b.anchor_date
              and a2.appointment_date <= b.anchor_date + 90
          )
      ))::int
  into v_anchor_count, v_rebook_30, v_rebook_90;

  -- Waitlist conversion: entries CREATED in the range (Cairo clock) are the
  -- denominator; doctor and service filters apply, status does not.
  select
    (count(*))::int,
    (count(*) filter (where w.status = 'booked'))::int,
    (count(*) filter (where w.status = 'waiting'))::int
  into v_wl_created, v_wl_booked, v_wl_waiting
  from public.waitlist_requests w
  where (w.created_at at time zone 'Africa/Cairo')::date
          between p_from_date and p_to_date
    and (v_doctor is null or w.doctor_slug = v_doctor)
    and (v_service is null or v_service = any (w.services));

  v_retention := jsonb_build_object(
    'new_patients', coalesce(v_new_patients, 0),
    'returning_patients', coalesce(v_returning_patients, 0),
    'rebooking_anchors', coalesce(v_anchor_count, 0),
    'rebooked_30', coalesce(v_rebook_30, 0),
    'rebooked_90', coalesce(v_rebook_90, 0),
    'waitlist_created', coalesce(v_wl_created, 0),
    'waitlist_booked', coalesce(v_wl_booked, 0),
    'waitlist_waiting', coalesce(v_wl_waiting, 0),
    'waitlist_conversion_rate',
      case when coalesce(v_wl_created, 0) > 0
        then round(v_wl_booked::numeric / v_wl_created::numeric, 4)::double precision
        else null end
  );

  -- =========================================================================
  -- Utilization: published windows (exceptions replace weekly hours) vs
  -- booked minutes of anchored, non-cancelled reservations.
  -- =========================================================================
  with days as (
    select d::date as day, extract(dow from d)::int as dow
    from generate_series(
      p_from_date::timestamp, p_to_date::timestamp, interval '1 day'
    ) as d
  ),
  doc_days as (
    select
      d.slug as doctor_slug,
      d.name_ar,
      d.name_en,
      dd.day,
      dd.dow,
      ex.kind as ex_kind,
      ex.starts_at_local as ex_starts,
      ex.ends_at_local as ex_ends
    from public.doctors d
    cross join days dd
    left join public.schedule_exceptions ex
      on ex.doctor_slug = d.slug and ex.exception_date = dd.day
    where (v_doctor is null or d.slug = v_doctor)
  ),
  windows as (
    select
      dd.doctor_slug, dd.name_ar, dd.name_en, dd.day,
      (dd.ex_kind = 'closed') as closed,
      case
        when dd.ex_kind = 'hours' then
          greatest(0, extract(epoch from (dd.ex_ends - dd.ex_starts)) / 60.0)::float8
        when dd.ex_kind = 'closed' then 0::float8
        else
          coalesce((
            select sum(extract(epoch from (w.ends_at_local - w.starts_at_local)) / 60.0)
            from public.doctor_weekly_hours w
            where w.doctor_slug = dd.doctor_slug and w.weekday = dd.dow
          ), 0)::float8
      end as published_minutes
    from doc_days dd
  ),
  booked as (
    select a.doctor as doctor_slug, a.appointment_date as day,
           sum(extract(epoch from (a.ends_at - a.starts_at)) / 60.0)::float8 as minutes
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or a.doctor = v_doctor)
      and a.status <> 'cancelled'
      and a.starts_at is not null
      and a.ends_at is not null
    group by 1, 2
  )
  select jsonb_build_object(
    'published_minutes', coalesce(sum(w.published_minutes), 0)::int,
    'booked_minutes', coalesce(sum(b.minutes), 0)::float8,
    'closed_days', (count(*) filter (where w.closed))::int,
    'utilization_rate',
      case when coalesce(sum(w.published_minutes), 0) > 0
        then round(coalesce(sum(b.minutes), 0)::numeric
          / sum(w.published_minutes)::numeric, 4)::double precision
        else null end,
    'per_doctor', coalesce((
      select jsonb_agg(jsonb_build_object(
          'doctor_slug', p.slug,
          'doctor_name_ar', p.name_ar,
          'doctor_name_en', p.name_en,
          'published_minutes', p.published,
          'booked_minutes', p.booked,
          'utilization_rate',
            case when p.published > 0
              then round(p.booked::numeric / p.published::numeric, 4)::double precision
              else null end
        ) order by p.slug)
      from (
        select w.doctor_slug as slug, w.name_ar, w.name_en,
               sum(w.published_minutes)::float8 as published,
               sum(coalesce(b.minutes, 0))::float8 as booked
        from windows w
        left join booked b on b.day = w.day and b.doctor_slug = w.doctor_slug
        group by w.doctor_slug, w.name_ar, w.name_en
      ) p
    ), '[]'::jsonb)
  )
  into v_utilization
  from windows w
  left join booked b on b.day = w.day and b.doctor_slug = w.doctor_slug;

  -- =========================================================================
  -- Money: snapshot family (issue #85) + ledger family (ADR-0005), never
  -- mixed. Snapshots follow every selected filter; ledger date range only.
  -- =========================================================================
  with f as (
    select a.total_price_egp, a.status
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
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
  )
  select
    coalesce(sum(f.total_price_egp), 0)::float8,
    (count(*) filter (where f.total_price_egp is not null))::int,
    (count(*) filter (where f.total_price_egp is null))::int,
    coalesce(sum(f.total_price_egp) filter (
      where f.status = 'completed' and f.total_price_egp is not null), 0)::float8,
    (count(*) filter (where f.status = 'completed'
      and f.total_price_egp is not null))::int
  into v_snap_total, v_snap_priced, v_snap_unpriced, v_avg_sum, v_avg_count
  from f;

  select
    coalesce(sum(case when l.kind = 'revenue' then l.amount end), 0)::float8,
    coalesce(sum(case when l.kind = 'expense' then l.amount end), 0)::float8
  into v_ledger_revenue, v_ledger_expenses
  from public.clinic_finance_entries l
  where l.entry_date between p_from_date and p_to_date;

  v_money := jsonb_build_object(
    'snapshots', jsonb_build_object(
      'booked_total', coalesce(v_snap_total, 0),
      'priced_appointments', coalesce(v_snap_priced, 0),
      'unpriced_appointments', coalesce(v_snap_unpriced, 0),
      'avg_visit_sum_egp', coalesce(v_avg_sum, 0),
      'avg_visit_count', coalesce(v_avg_count, 0),
      'avg_visit_value_egp',
        case when coalesce(v_avg_count, 0) > 0
          then round(v_avg_sum::numeric / v_avg_count::numeric, 2)::double precision
          else null end
    ),
    'ledger', jsonb_build_object(
      'revenue', coalesce(v_ledger_revenue, 0),
      'expenses', coalesce(v_ledger_expenses, 0),
      'net', coalesce(v_ledger_revenue, 0) - coalesce(v_ledger_expenses, 0),
      'filter_note', case
        when v_doctor is not null or v_service is not null or v_status is not null
          then 'Ledger revenue, expenses, and net follow the date range only; doctor, service, and status filters apply to appointment metrics.'
        else null end
    )
  );

  -- =========================================================================
  -- Operations: lead time, reschedules, busiest slots, notifications.
  -- =========================================================================
  with f as (
    select a.id, a.starts_at, a.created_at, a.appointment_date, a.reschedule_count
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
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
  )
  select
    coalesce(sum(
      case when f.starts_at is not null and f.created_at is not null
        then extract(epoch from (f.starts_at - f.created_at)) / 60.0 end
    ), 0)::float8,
    (count(*) filter (where f.starts_at is not null
      and f.created_at is not null))::int,
    coalesce(sum(f.reschedule_count), 0)::int,
    (count(*) filter (where f.reschedule_count > 0))::int,
    coalesce((
      select jsonb_build_object('weekday', bw.day_of_week, 'count', bw.cnt)
      from (
        select extract(dow from f2.appointment_date)::int as day_of_week,
               count(*)::int as cnt
        from f f2
        where f2.appointment_date is not null
        group by 1
        order by cnt desc, day_of_week asc
        limit 1
      ) bw
    ), null::jsonb),
    coalesce((
      select jsonb_build_object('hour', bh.hour_of_day, 'count', bh.cnt)
      from (
        select extract(hour from (f2.starts_at at time zone 'Africa/Cairo'))::int
                 as hour_of_day,
               count(*)::int as cnt
        from f f2
        where f2.starts_at is not null
        group by 1
        order by cnt desc, hour_of_day asc
        limit 1
      ) bh
    ), null::jsonb)
  into v_lead_total, v_lead_count, v_resched_total, v_resched_visits,
       v_busiest_weekday, v_busiest_hour
  from f;

  with f as (
    select a.id
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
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
  )
  select
    (count(*) filter (where n.status = 'pending'))::int,
    (count(*) filter (where n.status = 'sending'))::int,
    (count(*) filter (where n.status = 'sent'))::int,
    (count(*) filter (where n.status = 'cancelled'))::int,
    (count(*) filter (where n.status = 'failed'))::int
  into v_note_pending, v_note_sending, v_note_sent, v_note_cancelled, v_note_failed
  from f
  join public.appointment_notifications n on n.appointment_id = f.id;

  v_operations := jsonb_build_object(
    'lead', jsonb_build_object(
      'minutes_total', coalesce(v_lead_total, 0),
      'count', coalesce(v_lead_count, 0),
      'avg_lead_days',
        case when coalesce(v_lead_count, 0) > 0
          then round(v_lead_total::numeric / v_lead_count::numeric / 1440.0, 2)::double precision
          else null end
    ),
    'reschedule', jsonb_build_object(
      'count', coalesce(v_resched_total, 0),
      'visits', coalesce(v_resched_visits, 0)
    ),
    'busiest_weekday', v_busiest_weekday,
    'busiest_hour', v_busiest_hour,
    'notifications', jsonb_build_object(
      'pending', coalesce(v_note_pending, 0),
      'sending', coalesce(v_note_sending, 0),
      'sent', coalesce(v_note_sent, 0),
      'cancelled', coalesce(v_note_cancelled, 0),
      'failed', coalesce(v_note_failed, 0)
    )
  );

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'date_range', jsonb_build_object('from', p_from_date, 'to', p_to_date),
    'currency', 'EGP',
    'filters', jsonb_build_object(
      'doctor', v_doctor,
      'service', v_service,
      'status', v_status
    ),
    'kpis', jsonb_build_object(
      'attendance', v_attendance,
      'retention', v_retention,
      'utilization', v_utilization,
      'money', v_money,
      'operations', v_operations
    )
  );
end;
$$;


-- Retain notification rows while disrupted, but delivery claim remains restricted to active bookings.
create or replace function public.sync_appointment_notifications()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_active boolean;
  v_was_active boolean;
  v_anchored boolean;
  v_schedule_changed boolean;
  v_reminder_for timestamptz;
  v_feedback_for timestamptz;
begin
  v_active := new.status in ('pending', 'confirmed', 'reschedule_required');
  v_was_active := tg_op = 'UPDATE' and old.status in ('pending', 'confirmed', 'reschedule_required');
  -- An unanchored row (no absolute instant, e.g. legacy intake) cannot host
  -- a reminder or a feedback request yet; such tracking is deferred until
  -- the row is anchored (staff reconciliation / legacy migration).
  v_anchored := new.starts_at is not null and new.duration_minutes is not null;
  if tg_op = 'INSERT' then
    v_schedule_changed := true;
  else
    v_schedule_changed := old.starts_at is distinct from new.starts_at
                       or old.ends_at is distinct from new.ends_at;
  end if;
  v_reminder_for := case when v_anchored then new.starts_at - interval '2 hours' end;
  v_feedback_for := case when v_anchored and new.ends_at is not null
                         then new.ends_at + interval '2 hours' end;

  -- Deactivation: nothing still owed is deliverable anymore. A row already
  -- marked `sent` is left untouched — its sent time and scheduled time are
  -- the visit's delivered history.
  --   * Cancellation revokes ALL pending/in-flight rows: a cancelled visit
  --     owes neither a reminder nor a feedback request.
  --   * Completion revokes ONLY the pre-visit reminder; the feedback request
  --     stays pending because completion is exactly the gate that makes it
  --     deliverable.
  -- Cancellation revokes all outstanding notifications even when staff
  -- cancel an appointment that was already marked completed. In that state,
  -- the feedback row is still pending but must no longer be deliverable.
  if tg_op = 'UPDATE'
     and new.status = 'cancelled'
     and old.status is distinct from 'cancelled' then
    update public.appointment_notifications
       set status = 'cancelled',
           last_reason = 'appointment_cancelled',
           updated_at = v_now
     where appointment_id = new.id
       and status in ('pending', 'sending');
    return new;
  end if;

  -- Completion revokes only the pre-visit reminder; feedback remains owed.
  if tg_op = 'UPDATE' and v_was_active and new.status = 'completed' then
    update public.appointment_notifications
       set status = 'cancelled',
           last_reason = 'appointment_completed',
           updated_at = v_now
     where appointment_id = new.id
       and type = 'reminder'
       and status in ('pending', 'sending');
    return new;
  end if;

  if not v_active or not v_anchored then
    return new;
  end if;

  -- Revival: a cancelled/completed visit was re-activated (staff_reschedule
  -- re-confirms cancelled visits). Rows revoked by that deactivation come
  -- back as pending; their effective times are recomputed below if the
  -- schedule changed.
  if tg_op = 'UPDATE' and not v_was_active then
    update public.appointment_notifications
       set status = 'pending',
           next_retry_at = null,
           last_reason = null,
           updated_at = v_now
     where appointment_id = new.id
       and status = 'cancelled'
       and last_reason in ('appointment_cancelled', 'appointment_completed');
  end if;

  -- Create what is missing; duplicates are structurally impossible.
  -- The reminder needs only an anchored start; the feedback request is
  -- created only when the visit's scheduled end is known, so a degenerate
  -- row can never break the appointment write itself.
  insert into public.appointment_notifications (appointment_id, type, scheduled_for)
  values (new.id, 'reminder', v_reminder_for)
  on conflict (appointment_id, type) do nothing;

  if v_feedback_for is not null then
    insert into public.appointment_notifications (appointment_id, type, scheduled_for)
    values (new.id, 'feedback_request', v_feedback_for)
    on conflict (appointment_id, type) do nothing;
  end if;

  -- Reschedule: pending rows ride the visit's new times, in the same
  -- transaction as the appointment change itself. Sent rows never move —
  -- what was already delivered keeps its original scheduled/sent times.
  if v_schedule_changed then
    update public.appointment_notifications
       set scheduled_for = case type
             when 'reminder' then v_reminder_for
             else v_feedback_for
           end,
           updated_at = v_now
     where appointment_id = new.id
       and status = 'pending';
  end if;

  return new;
end;
$$;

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

  if v_status not in ('confirmed', 'pending', 'reschedule_required') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  update public.appointments set status = 'cancelled' where id = p_id;
  delete from public.appointment_access_tokens where appointment_id = p_id;
  return jsonb_build_object('ok', true, 'code', null);
end;
$$;

revoke execute on function public.sync_appointment_notifications() from public, anon, authenticated;
revoke execute on function public.staff_cancel_appointment(uuid) from public, anon;
grant execute on function public.staff_cancel_appointment(uuid) to authenticated;
