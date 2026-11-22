-- Issue #211: deliver schedule-disruption notices through the existing
-- authenticated notification claim/report queue. Message delivery remains
-- n8n-owned; the queue never includes internal leave reasons or plaintext
-- self-service tokens.

alter table public.appointments
  add column if not exists disruption_cycle_id uuid;

alter table public.appointment_notifications
  drop constraint if exists appointment_notifications_type_check;
alter table public.appointment_notifications
  add constraint appointment_notifications_type_check
  check (type in (
    'reminder', 'feedback_request',
    'schedule_disruption', 'schedule_disruption_correction'
  ));

alter table public.appointment_notifications
  add column if not exists disruption_cycle_id uuid,
  add column if not exists self_service_token_hash text,
  add column if not exists self_service_token_envelope text;

alter table public.appointment_notifications
  drop constraint if exists appointment_notifications_appointment_id_type_key;
alter table public.appointment_notifications
  drop constraint if exists appointment_notifications_disruption_cycle_shape;
alter table public.appointment_notifications
  add constraint appointment_notifications_disruption_cycle_shape check (
    (type in ('reminder', 'feedback_request') and disruption_cycle_id is null
      and self_service_token_hash is null and self_service_token_envelope is null)
    or
    (type = 'schedule_disruption' and disruption_cycle_id is not null
      and (
        (self_service_token_hash is null and self_service_token_envelope is null)
        or (self_service_token_hash is not null and self_service_token_envelope is not null)
        or (self_service_token_hash is not null and self_service_token_envelope is null
            and status in ('sent', 'cancelled'))
      ))
    or
    (type = 'schedule_disruption_correction' and disruption_cycle_id is not null
      and self_service_token_hash is null and self_service_token_envelope is null)
  );
alter table public.appointment_notifications
  drop constraint if exists appointment_notifications_token_hash_format;
alter table public.appointment_notifications
  add constraint appointment_notifications_token_hash_format
  check (self_service_token_hash is null or self_service_token_hash ~ '^[0-9a-f]{64}$');

create unique index if not exists appointment_notifications_standard_once_idx
  on public.appointment_notifications (appointment_id, type)
  where type in ('reminder', 'feedback_request');
create unique index if not exists appointment_notifications_disruption_cycle_once_idx
  on public.appointment_notifications (appointment_id, type, disruption_cycle_id)
  where type in ('schedule_disruption', 'schedule_disruption_correction');
create index if not exists appointment_notifications_disruption_due_idx
  on public.appointment_notifications (scheduled_for, id)
  where type in ('schedule_disruption', 'schedule_disruption_correction')
    and status in ('pending', 'sending');

-- #210 broadened this trigger so a reschedule_required visit keeps its
-- reminder/feedback rows pending. The old ON CONFLICT (appointment_id,type)
-- target cannot infer the partial unique index after the queue is split by
-- disruption cycle, so preserve the lifecycle logic with untargeted conflict
-- handling (which still ignores duplicates under either partial unique index).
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
  v_was_active := tg_op = 'UPDATE'
    and old.status in ('pending', 'confirmed', 'reschedule_required');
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

  if tg_op = 'UPDATE' and new.status = 'cancelled'
     and old.status is distinct from 'cancelled' then
    update public.appointment_notifications
       set status = 'cancelled', last_reason = 'appointment_cancelled', updated_at = v_now
     where appointment_id = new.id and status in ('pending', 'sending');
    return new;
  end if;

  if tg_op = 'UPDATE' and v_was_active and new.status = 'completed' then
    update public.appointment_notifications
       set status = 'cancelled', last_reason = 'appointment_completed', updated_at = v_now
     where appointment_id = new.id and type = 'reminder' and status in ('pending', 'sending');
    return new;
  end if;

  if not v_active or not v_anchored then return new; end if;

  if tg_op = 'UPDATE' and not v_was_active then
    update public.appointment_notifications
       set status = 'pending', next_retry_at = null, last_reason = null, updated_at = v_now
     where appointment_id = new.id and status = 'cancelled'
       and last_reason in ('appointment_cancelled', 'appointment_completed');
  end if;

  insert into public.appointment_notifications (appointment_id, type, scheduled_for)
  values (new.id, 'reminder', v_reminder_for) on conflict do nothing;
  if v_feedback_for is not null then
    insert into public.appointment_notifications (appointment_id, type, scheduled_for)
    values (new.id, 'feedback_request', v_feedback_for) on conflict do nothing;
  end if;

  if v_schedule_changed then
    update public.appointment_notifications
       set scheduled_for = case type when 'reminder' then v_reminder_for else v_feedback_for end,
           updated_at = v_now
     where appointment_id = new.id and status = 'pending';
  end if;
  return new;
end;
$$;
revoke execute on function public.sync_appointment_notifications() from public, anon, authenticated;

comment on column public.appointments.disruption_cycle_id is
  'Stable identifier for the most recent schedule-disruption cycle; changes only when a new cycle begins.';
comment on column public.appointment_notifications.self_service_token_envelope is
  'AES-GCM envelope for a disruption self-service token; ciphertext only, decrypted inside notification-delivery.';

-- Assign one cycle id at the first transition into the unresolved state. A
-- later, separate disruption receives a new id after the appointment returns
-- to an active state.
create or replace function public.assign_appointment_disruption_cycle()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status in ('pending', 'confirmed') and new.status = 'reschedule_required' then
    new.disruption_cycle_id := gen_random_uuid();
  end if;
  return new;
end;
$$;
revoke execute on function public.assign_appointment_disruption_cycle() from public, anon, authenticated;
drop trigger if exists appointments_assign_disruption_cycle on public.appointments;
create trigger appointments_assign_disruption_cycle
  before update of status on public.appointments
  for each row
  when (old.status in ('pending', 'confirmed') and new.status = 'reschedule_required')
  execute function public.assign_appointment_disruption_cycle();

create or replace function public.queue_appointment_disruption_notice()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_notice_status text;
  v_notice_attempt_count integer;
  v_token_hash text;
  v_is_exception_restore boolean :=
    current_setting('app.schedule_disruption_resolution', true) = 'exception_restore';
begin
  if old.status in ('pending', 'confirmed') and new.status = 'reschedule_required' then
    insert into public.appointment_notifications
      (appointment_id, type, disruption_cycle_id, scheduled_for)
    values (new.id, 'schedule_disruption', new.disruption_cycle_id, now())
    on conflict (appointment_id, type, disruption_cycle_id)
      where type in ('schedule_disruption', 'schedule_disruption_correction')
      do nothing;
    return new;
  end if;

  if old.status = 'reschedule_required' and new.status in ('confirmed', 'cancelled') then
    select n.status, n.attempt_count, n.self_service_token_hash
      into v_notice_status, v_notice_attempt_count, v_token_hash
      from public.appointment_notifications n
     where n.appointment_id = new.id
       and n.type = 'schedule_disruption'
       and n.disruption_cycle_id = old.disruption_cycle_id
     for update;

    if v_is_exception_restore and new.status = 'confirmed' then
      -- A claimed/sending event might already have reached WhatsApp, so treat
      -- it as possibly delivered. n8n deduplicates by the stable delivery id.
      if v_notice_status in ('sent', 'sending', 'failed')
         or (v_notice_status = 'pending' and coalesce(v_notice_attempt_count, 0) > 0) then
        insert into public.appointment_notifications
          (appointment_id, type, disruption_cycle_id, scheduled_for)
        values (new.id, 'schedule_disruption_correction', old.disruption_cycle_id, now())
        on conflict (appointment_id, type, disruption_cycle_id)
          where type in ('schedule_disruption', 'schedule_disruption_correction')
          do nothing;
      elsif v_notice_status = 'pending' and coalesce(v_notice_attempt_count, 0) = 0
            and v_token_hash is not null then
        -- The notice was never sent; revoke its undelivered link material.
        delete from public.appointment_access_tokens
         where appointment_id = new.id and token_hash = v_token_hash;
      end if;

      update public.appointment_notifications
         set status = 'cancelled',
             last_reason = 'appointment_restored',
             self_service_token_envelope = null,
             self_service_token_hash = case when v_notice_status in ('sending', 'failed')
                 or (v_notice_status = 'pending' and coalesce(v_notice_attempt_count, 0) > 0)
               then self_service_token_hash else null end,
             claimed_at = null,
             next_retry_at = null,
             updated_at = now()
       where appointment_id = new.id
         and disruption_cycle_id = old.disruption_cycle_id
         and type = 'schedule_disruption'
         and status in ('pending', 'sending', 'failed');
    else
      -- A patient/staff reschedule or cancellation resolves the disruption
      -- directly; do not send a misleading correction. Pending corrections
      -- are also obsolete once the visit has been changed or cancelled.
      if v_notice_status = 'pending' and coalesce(v_notice_attempt_count, 0) = 0
         and v_token_hash is not null then
        delete from public.appointment_access_tokens
         where appointment_id = new.id and token_hash = v_token_hash;
      end if;
      update public.appointment_notifications
         set status = 'cancelled',
             last_reason = case when new.status = 'cancelled'
               then 'appointment_cancelled' else 'appointment_resolved' end,
             self_service_token_envelope = null,
             self_service_token_hash = case when status = 'sending'
               then self_service_token_hash else null end,
             claimed_at = null,
             next_retry_at = null,
             updated_at = now()
       where appointment_id = new.id
         and disruption_cycle_id = old.disruption_cycle_id
         and type in ('schedule_disruption', 'schedule_disruption_correction')
         and status in ('pending', 'sending', 'failed');
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.queue_appointment_disruption_notice() from public, anon, authenticated;
drop trigger if exists appointments_queue_disruption_notice on public.appointments;
create trigger appointments_queue_disruption_notice
  after update of status on public.appointments
  for each row
  when (
    (old.status in ('pending', 'confirmed') and new.status = 'reschedule_required')
    or (old.status = 'reschedule_required' and new.status in ('confirmed', 'cancelled'))
  )
  execute function public.queue_appointment_disruption_notice();

-- Once a delivery is terminal, its retry ciphertext is no longer needed.
-- The token hash remains available for the patient's link until normal
-- self-service resolution revokes it.
create or replace function public.scrub_schedule_disruption_envelope()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.type = 'schedule_disruption'
     and new.status in ('sent', 'cancelled')
     and new.self_service_token_envelope is not null then
    update public.appointment_notifications
       set self_service_token_envelope = null,
           updated_at = now()
     where id = new.id;
  end if;
  return new;
end;
$$;
revoke execute on function public.scrub_schedule_disruption_envelope() from public, anon, authenticated;
drop trigger if exists appointment_notifications_scrub_disruption_envelope on public.appointment_notifications;
create trigger appointment_notifications_scrub_disruption_envelope
  after update of status on public.appointment_notifications
  for each row
  execute function public.scrub_schedule_disruption_envelope();

-- Restore only unresolved visits whose entire reserved interval no longer
-- overlaps any current schedule exception. This handles overlapping
-- exceptions and full service+buffer intervals, with half-open boundaries.
create or replace function public.appointment_has_schedule_disruption(p_appointment_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.appointments a
      join public.schedule_exceptions e on e.doctor_slug = a.doctor
     cross join lateral (
       select (e.exception_date::timestamp at time zone 'Africa/Cairo') as day_start,
              ((e.exception_date + 1)::timestamp at time zone 'Africa/Cairo') as day_end,
              (e.exception_date::text || ' ' || e.starts_at_local::text)::timestamp
                at time zone 'Africa/Cairo' as open_start,
              (e.exception_date::text || ' ' || e.ends_at_local::text)::timestamp
                at time zone 'Africa/Cairo' as open_end
     ) b
     where a.id = p_appointment_id
       and a.starts_at is not null and a.ends_at is not null
       and a.starts_at < b.day_end and a.ends_at > b.day_start
       and (
         e.kind = 'closed'
         or (e.kind = 'hours' and (a.starts_at < b.open_start or a.ends_at > b.open_end))
       )
  );
$$;
revoke execute on function public.appointment_has_schedule_disruption(uuid) from public, anon, authenticated;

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
    if not public.appointment_has_schedule_disruption(v_row.id) then
      perform set_config('app.schedule_disruption_resolution', 'exception_restore', true);
      update public.appointments
         set status = 'confirmed'
       where id = v_row.id and status = 'reschedule_required';
      if found then v_restored := v_restored + 1; end if;
    end if;
  end loop;
  return v_restored;
end;
$$;
revoke execute on function public.restore_unaffected_disrupted_appointments(text, date)
  from public, anon, authenticated;

-- Preserve the same lock order as #210: all affected appointment rows by id,
-- then the doctor row; only then re-evaluate, write the exception, disrupt,
-- and restore appointments in the same transaction.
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
  v_restored integer;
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
  if p_preview_id is null then return jsonb_build_object('ok', false, 'code', 'invalid_preview'); end if;
  select * into v_preview from public.admin_schedule_exception_previews
    where id = p_preview_id and actor_user_id = v_user
      and doctor_slug = p_doctor and exception_date = p_date
    for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'preview_not_found'); end if;
  if v_preview.consumed_at is not null then return jsonb_build_object('ok', false, 'code', 'preview_used'); end if;
  if v_preview.expires_at <= now() then return jsonb_build_object('ok', false, 'code', 'preview_expired'); end if;

  v_day_start := p_date::timestamp at time zone 'Africa/Cairo';
  v_day_end := (p_date + 1)::timestamp at time zone 'Africa/Cairo';
  perform a.id from public.appointments a
   where a.doctor = v_preview.doctor_slug
     and a.starts_at is not null and a.ends_at is not null
     and a.starts_at < v_day_end and a.ends_at > v_day_start
     and a.status in ('pending', 'confirmed', 'reschedule_required')
   order by a.id for update;
  perform 1 from public.doctors d where d.slug = v_preview.doctor_slug for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;

  v_current := public.admin_schedule_exception_impact_snapshot(
    v_preview.doctor_slug, v_preview.exception_date, v_preview.patch);
  if v_current is distinct from v_preview.snapshot then
    update public.admin_schedule_exception_previews set consumed_at = now() where id = p_preview_id;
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
    kind = excluded.kind, starts_at_local = excluded.starts_at_local,
    ends_at_local = excluded.ends_at_local, reason_ar = excluded.reason_ar,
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
        'schedule_exception.disrupt_appointments', 'appointment', v_item ->> 'id',
        jsonb_build_array(jsonb_build_object(
          'field', 'status', 'before', v_item -> 'status', 'after', '"reschedule_required"'::jsonb)));
    end if;
  end loop;

  v_restored := public.restore_unaffected_disrupted_appointments(v_preview.doctor_slug, v_preview.exception_date);
  update public.admin_schedule_exception_previews set consumed_at = now() where id = p_preview_id;
  return jsonb_build_object('ok', true, 'code', null, 'exception', v_after,
    'affected_count', jsonb_array_length(v_current -> 'affected'), 'restored_count', v_restored);
end;
$$;
revoke execute on function public.admin_confirm_schedule_exception(text, date, uuid) from public, anon;
grant execute on function public.admin_confirm_schedule_exception(text, date, uuid) to authenticated;

-- Removing a restriction cannot create a new disruption, so deletion remains
-- one administrator action; affected unresolved visits are restored only when
-- no other overlapping exception still affects their complete interval.
create or replace function public.admin_delete_schedule_exception(
  p_doctor text,
  p_date date
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.schedule_exceptions%rowtype;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_restored integer;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_doctor is null or btrim(p_doctor) = '' or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;
  if p_date is null then return jsonb_build_object('ok', false, 'code', 'invalid_date'); end if;

  v_day_start := p_date::timestamp at time zone 'Africa/Cairo';
  v_day_end := (p_date + 1)::timestamp at time zone 'Africa/Cairo';
  perform a.id from public.appointments a
   where a.doctor = p_doctor and a.starts_at is not null and a.ends_at is not null
     and a.starts_at < v_day_end and a.ends_at > v_day_start
     and a.status in ('pending', 'confirmed', 'reschedule_required')
   order by a.id for update;
  perform 1 from public.doctors d where d.slug = p_doctor for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;

  delete from public.schedule_exceptions e
   where e.doctor_slug = p_doctor and e.exception_date = p_date
   returning * into v_row;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;

  perform public.admin_record_changes(
    'schedule_exception.delete', 'schedule_exception', p_doctor || '/' || p_date::text,
    jsonb_build_array(
      jsonb_build_object('field', 'id', 'before', v_row.id, 'after', null),
      jsonb_build_object('field', 'exception_date', 'before', v_row.exception_date, 'after', null),
      jsonb_build_object('field', 'kind', 'before', v_row.kind, 'after', null),
      jsonb_build_object('field', 'starts_at_local', 'before', to_char(v_row.starts_at_local, 'HH24:MI'), 'after', null),
      jsonb_build_object('field', 'ends_at_local', 'before', to_char(v_row.ends_at_local, 'HH24:MI'), 'after', null),
      jsonb_build_object('field', 'reason_ar', 'before', v_row.reason_ar, 'after', null),
      jsonb_build_object('field', 'reason_en', 'before', v_row.reason_en, 'after', null)));

  v_restored := public.restore_unaffected_disrupted_appointments(p_doctor, p_date);
  return jsonb_build_object('ok', true, 'code', null, 'doctor', p_doctor,
    'exception_date', p_date::text, 'restored_count', v_restored);
end;
$$;
revoke execute on function public.admin_delete_schedule_exception(text, date) from public, anon;
grant execute on function public.admin_delete_schedule_exception(text, date) to authenticated;

-- Atomic, service-role-only storage for a disruption link. The token hash is
-- stored in appointment_access_tokens; only a service-key-derived AES-GCM
-- envelope is stored on the queue row. Repeated claims return the same
-- envelope and therefore the same patient URL.
create or replace function public.store_schedule_disruption_link(
  p_notification_id uuid,
  p_token_hash text,
  p_token_envelope text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.appointment_notifications%rowtype;
  v_existing_appointment uuid;
begin
  if auth.role() <> 'service_role' then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_notification_id is null or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_token_envelope is null or length(p_token_envelope) > 4096
     or p_token_envelope !~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_link');
  end if;
  select * into v_row from public.appointment_notifications
   where id = p_notification_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_row.type <> 'schedule_disruption' or v_row.status <> 'sending' then
    return jsonb_build_object('ok', false, 'code', 'not_claimed');
  end if;
  if v_row.self_service_token_envelope is not null then
    return jsonb_build_object('ok', true, 'code', null,
      'token_envelope', v_row.self_service_token_envelope);
  end if;

  insert into public.appointment_access_tokens (appointment_id, token_hash, is_primary)
  values (v_row.appointment_id, p_token_hash, false)
  on conflict (token_hash) do nothing;
  select t.appointment_id into v_existing_appointment
    from public.appointment_access_tokens t where t.token_hash = p_token_hash;
  if v_existing_appointment is distinct from v_row.appointment_id then
    return jsonb_build_object('ok', false, 'code', 'token_conflict');
  end if;

  update public.appointment_notifications
     set self_service_token_hash = p_token_hash,
         self_service_token_envelope = p_token_envelope,
         updated_at = now()
   where id = v_row.id;
  return jsonb_build_object('ok', true, 'code', null, 'token_envelope', p_token_envelope);
end;
$$;
revoke execute on function public.store_schedule_disruption_link(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.store_schedule_disruption_link(uuid, text, text) to service_role;

-- Backfill appointments already moved to the unresolved state by #210 before
-- this migration was installed. The claim worker will create each secure
-- link on first claim.
update public.appointments
   set disruption_cycle_id = coalesce(disruption_cycle_id, gen_random_uuid())
 where status = 'reschedule_required';

insert into public.appointment_notifications (appointment_id, type, disruption_cycle_id, scheduled_for)
select a.id, 'schedule_disruption', a.disruption_cycle_id, now()
  from public.appointments a
 where a.status = 'reschedule_required'
   and a.disruption_cycle_id is not null
on conflict (appointment_id, type, disruption_cycle_id)
  where type in ('schedule_disruption', 'schedule_disruption_correction')
  do nothing;

-- Replace only the worker's claim RPC; the existing report RPC remains the
-- source of truth for retry/backoff, attempt limits, and safe outcomes.
create or replace function public.claim_appointment_notifications(
  p_limit integer default 50,
  p_appointment_ids uuid[] default null,
  p_now timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_limit integer := coalesce(p_limit, 50);
  v_items jsonb := '[]'::jsonb;
  r record;
begin
  if v_limit < 1 then v_limit := 1; end if;
  if v_limit > 100 then v_limit := 100; end if;

  update public.appointment_notifications n
     set status = 'cancelled', last_reason = 'appointment_already_started', updated_at = v_now
    from public.appointments a
   where a.id = n.appointment_id and a.status in ('pending', 'confirmed')
     and a.starts_at <= v_now and n.type = 'reminder' and n.status = 'pending';

  for r in
    select n.*, a.status as appointment_status, a.email as appointment_email,
           a.phone as appointment_phone, a.full_name as patient_full_name,
           a.starts_at as visit_start, a.ends_at as visit_end,
           a.booking_reference, a.doctor as doctor_slug,
           a.disruption_cycle_id as appointment_disruption_cycle_id,
           d.name_ar as doctor_name_ar, d.name_en as doctor_name_en
      from public.appointment_notifications n
      join public.appointments a on a.id = n.appointment_id
      left join public.doctors d on d.slug = a.doctor
     where (n.status = 'pending'
          or (n.status = 'sending' and n.claimed_at < v_now - interval '10 minutes'))
       and n.scheduled_for <= v_now
       and (n.next_retry_at is null or n.next_retry_at <= v_now)
       and (
             (n.type = 'reminder' and a.status in ('pending', 'confirmed'))
          or (n.type = 'feedback_request' and a.status = 'completed')
          or (n.type = 'schedule_disruption' and a.status = 'reschedule_required'
              and n.disruption_cycle_id = a.disruption_cycle_id)
          or (n.type = 'schedule_disruption_correction' and a.status = 'confirmed'
              and n.disruption_cycle_id = a.disruption_cycle_id)
       )
       and (p_appointment_ids is null or a.id = any(p_appointment_ids))
     order by n.scheduled_for, n.id
     limit v_limit
     for update of n skip locked
  loop
    update public.appointment_notifications
       set status = 'sending', claimed_at = v_now, attempt_count = attempt_count + 1,
           next_retry_at = null, updated_at = v_now
     where id = r.id;

    if r.type in ('reminder', 'feedback_request') then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'scheduled_for', r.scheduled_for, 'attempt_count', r.attempt_count + 1,
        'appointment_email', r.appointment_email, 'appointment_phone', r.appointment_phone,
        'patient_name', r.patient_full_name, 'visit_start', r.visit_start, 'visit_end', r.visit_end));
    elsif r.type = 'schedule_disruption' then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'disruption_cycle_id', r.disruption_cycle_id,
        'appointment_phone', r.appointment_phone, 'patient_name', r.patient_full_name,
        'booking_reference', r.booking_reference,
        'doctor', jsonb_build_object('slug', r.doctor_slug, 'name_ar', r.doctor_name_ar, 'name_en', r.doctor_name_en),
        'visit_time_local', to_char(r.visit_start at time zone 'Africa/Cairo', 'YYYY-MM-DD HH12:MI AM'),
        'patient_message', 'نعتذر، طبيبك غير متاح في موعدك الحالي. استخدم الرابط الآمن لاختيار موعد بديل.',
        'self_service_token_envelope', r.self_service_token_envelope));
    else
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'disruption_cycle_id', r.disruption_cycle_id,
        'appointment_phone', r.appointment_phone, 'patient_name', r.patient_full_name,
        'booking_reference', r.booking_reference,
        'doctor', jsonb_build_object('slug', r.doctor_slug, 'name_ar', r.doctor_name_ar, 'name_en', r.doctor_name_en),
        'visit_time_local', to_char(r.visit_start at time zone 'Africa/Cairo', 'YYYY-MM-DD HH12:MI AM'),
        'patient_message', 'لم يعد موعدك متأثرًا. يُرجى الاحتفاظ بموعدك الأصلي.'));
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'code', null, 'items', v_items);
end;
$$;
revoke execute on function public.claim_appointment_notifications(integer, uuid[], timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_appointment_notifications(integer, uuid[], timestamptz)
  to service_role;

-- Existing clients continue receiving the unchanged reminder/feedback item
-- shape. The server handler strips the internal cycle id and ciphertext from
-- disruption claims before returning a minimal n8n event.
