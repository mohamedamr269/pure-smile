-- Issue #221: database-clock reminders and expiry for deposit reservations.
-- WhatsApp delivery remains behind notification-delivery's existing
-- claim/report worker; this migration never calls a provider or n8n.

create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;

alter table public.appointment_notifications
  drop constraint if exists appointment_notifications_type_check;
alter table public.appointment_notifications
  add constraint appointment_notifications_type_check
  check (type in (
    'reminder', 'feedback_request',
    'schedule_disruption', 'schedule_disruption_correction',
    'deposit_payment_instructions', 'deposit_payment_reminder',
    'deposit_review_request', 'deposit_approved', 'deposit_rejected', 'deposit_expired'
  ));
-- The preceding schedule-disruption migration added a shape constraint that
-- intentionally listed only its original event types. Extend that same
-- invariant so deposit events cannot carry disruption credentials either.
alter table public.appointment_notifications
  drop constraint if exists appointment_notifications_disruption_cycle_shape;
alter table public.appointment_notifications
  add constraint appointment_notifications_disruption_cycle_shape check (
    (type in ('reminder', 'feedback_request', 'deposit_payment_instructions',
              'deposit_payment_reminder', 'deposit_review_request', 'deposit_approved',
              'deposit_rejected', 'deposit_expired')
      and disruption_cycle_id is null
      and self_service_token_hash is null and self_service_token_envelope is null)
    or
    (type = 'schedule_disruption' and disruption_cycle_id is not null
      and ((self_service_token_hash is null and self_service_token_envelope is null)
        or (self_service_token_hash is not null and self_service_token_envelope is not null)
        or (self_service_token_hash is not null and self_service_token_envelope is null
            and status in ('sent', 'cancelled'))))
    or
    (type = 'schedule_disruption_correction' and disruption_cycle_id is not null
      and self_service_token_hash is null and self_service_token_envelope is null)
  );

create unique index if not exists appointment_notifications_deposit_once_idx
  on public.appointment_notifications (appointment_id, type)
  where type in (
    'deposit_payment_instructions', 'deposit_payment_reminder',
    'deposit_review_request', 'deposit_approved', 'deposit_rejected', 'deposit_expired'
  );
create index if not exists appointments_deposit_expiry_idx
  on public.appointments (deposit_due_at, id)
  where status = 'pending' and deposit_payment_state = 'awaiting_payment';

create or replace function public.sync_deposit_notification_events()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  if tg_op = 'INSERT' then
    if new.status = 'pending'
       and new.deposit_payment_state = 'awaiting_payment'
       and new.deposit_amount_egp > 0
       and new.deposit_due_at is not null then
      -- Payment instructions and the payment-group review request are due
      -- immediately. The reminder is exactly 30 database-clock minutes from
      -- booking creation; the one-hour cutoff itself is enforced separately.
      insert into public.appointment_notifications (appointment_id, type, scheduled_for)
      values
        (new.id, 'deposit_payment_instructions', coalesce(new.created_at, v_now)),
        (new.id, 'deposit_payment_reminder', coalesce(new.created_at, v_now) + interval '30 minutes'),
        (new.id, 'deposit_review_request', coalesce(new.created_at, v_now))
      on conflict do nothing;
    end if;
    return new;
  end if;

  -- The booking RPC first creates the ordinary appointment, then changes it
  -- to awaiting_payment inside the same transaction. Queue the deposit events
  -- on that transition too; direct INSERT-only handling misses real bookings.
  if old.deposit_payment_state is distinct from 'awaiting_payment'
     and new.deposit_payment_state = 'awaiting_payment'
     and new.status = 'pending'
     and new.deposit_amount_egp > 0
     and new.deposit_due_at is not null then
    insert into public.appointment_notifications (appointment_id, type, scheduled_for)
    values
      (new.id, 'deposit_payment_instructions', coalesce(new.created_at, v_now)),
      (new.id, 'deposit_payment_reminder', coalesce(new.created_at, v_now) + interval '30 minutes'),
      (new.id, 'deposit_review_request', coalesce(new.created_at, v_now))
    on conflict do nothing;
  end if;

  if old.deposit_payment_state is distinct from new.deposit_payment_state
     and old.deposit_payment_state in ('awaiting_payment', 'paused_for_disruption') then
    if new.deposit_payment_state in ('approved', 'rejected', 'expired', 'cancelled') then
      -- Revoke not-yet-delivered payment instructions/reminders/group requests
      -- before inserting the one terminal patient notice below.
      update public.appointment_notifications
         set status = 'cancelled', last_reason = 'deposit_state_terminal', updated_at = v_now
       where appointment_id = new.id
         and type in ('deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request')
         and status in ('pending', 'sending');

      if new.deposit_payment_state in ('approved', 'rejected', 'expired') then
        insert into public.appointment_notifications (appointment_id, type, scheduled_for)
        values (new.id, 'deposit_' || new.deposit_payment_state, v_now)
        on conflict do nothing;
      end if;
    end if;
  elsif new.status = 'cancelled' and old.status is distinct from 'cancelled' then
    update public.appointment_notifications
       set status = 'cancelled', last_reason = 'appointment_cancelled', updated_at = v_now
     where appointment_id = new.id
       and type in ('deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request')
       and status in ('pending', 'sending');
  end if;

  -- A disruption pauses payment review. When #222 resumes payment on an
  -- accepted replacement quote, its new one-hour deadline re-times the sole
  -- still-pending reminder without creating a duplicate delivery identity.
  if new.deposit_payment_state = 'awaiting_payment'
     and new.deposit_due_at is distinct from old.deposit_due_at then
    update public.appointment_notifications
       set scheduled_for = new.deposit_due_at - interval '30 minutes',
           next_retry_at = null, last_reason = null, status = 'pending', updated_at = v_now
     where appointment_id = new.id and type = 'deposit_payment_reminder'
       and status in ('pending', 'sending', 'cancelled');
  end if;

  return new;
end;
$$;
revoke execute on function public.sync_deposit_notification_events() from public, anon, authenticated;

drop trigger if exists appointments_zz_deposit_notification_events on public.appointments;
create trigger appointments_zz_deposit_notification_events
  after insert or update on public.appointments
  for each row execute function public.sync_deposit_notification_events();

create or replace function public.expire_deposit_pending_appointments(p_limit integer default 100)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 100), 500));
  v_now timestamptz;
  v_row record;
  v_expired integer := 0;
begin
  for v_row in
    select a.id, a.booking_reference, a.deposit_amount_egp, a.deposit_due_at
      from public.appointments a
     where a.status = 'pending'
       and a.deposit_payment_state = 'awaiting_payment'
       and a.deposit_due_at <= clock_timestamp()
     order by a.deposit_due_at, a.id
     limit v_limit
     for update of a skip locked
  loop
    -- Read the authoritative database clock only after obtaining the row lock.
    v_now := clock_timestamp();
    if v_row.deposit_due_at > v_now then continue; end if;

    update public.appointments
       set status = 'cancelled', deposit_payment_state = 'expired'
     where id = v_row.id
       and status = 'pending'
       and deposit_payment_state = 'awaiting_payment';

    if found then
      delete from public.appointment_access_tokens where appointment_id = v_row.id;
      delete from public.appointment_sessions where appointment_id = v_row.id;
      insert into public.appointment_deposit_reviews (
        appointment_id, booking_reference, decision, channel, actor_identity,
        outcome, deposit_amount_egp, reviewed_at
      ) values (
        v_row.id, v_row.booking_reference, 'expired', 'system',
        'system:deposit-deadline', 'expired', v_row.deposit_amount_egp, v_now
      ) on conflict do nothing;
      v_expired := v_expired + 1;
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'expired_count', v_expired);
end;
$$;
revoke execute on function public.expire_deposit_pending_appointments(integer) from public, anon, authenticated;
grant execute on function public.expire_deposit_pending_appointments(integer) to service_role;

-- The task is database-owned and runs independently of browser or n8n clocks.
-- notification-delivery may also invoke the same idempotent expiry RPC before
-- claiming rows, so overdue events can be delivered on that same poll.
do $$
declare
  v_job_id bigint;
begin
  select jobid into v_job_id from cron.job where jobname = 'expire-deposit-pending-appointments';
  if v_job_id is not null then perform cron.unschedule(v_job_id); end if;
  perform cron.schedule(
    'expire-deposit-pending-appointments',
    '* * * * *',
    'select public.expire_deposit_pending_appointments(100);'
  );
end;
$$;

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
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_items jsonb := '[]'::jsonb;
  r record;
begin
  -- Worker claims are a trusted server operation. A simulated clock is kept
  -- solely for isolated integration testing and is never forwarded by n8n.
  if auth.role() is distinct from 'service_role' then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'items', '[]'::jsonb);
  end if;

  perform public.expire_deposit_pending_appointments(100);

  update public.appointment_notifications n
     set status = 'cancelled', last_reason = 'appointment_already_started', updated_at = v_now
    from public.appointments a
   where a.id = n.appointment_id and a.status in ('pending', 'confirmed')
     and a.starts_at <= v_now and n.type = 'reminder' and n.status = 'pending';

  for r in
    select n.*, a.status as appointment_status, a.deposit_payment_state,
           a.email as appointment_email, a.phone as appointment_phone,
           a.full_name as patient_full_name, a.starts_at as visit_start,
           a.ends_at as visit_end, a.booking_reference,
           a.deposit_amount_egp, a.deposit_due_at,
           a.payment_method_name_snapshot, a.payment_method_account_snapshot,
           a.payment_instructions_ar_snapshot, a.payment_instructions_en_snapshot,
           a.doctor as doctor_slug, d.name_ar as doctor_name_ar, d.name_en as doctor_name_en,
           a.disruption_cycle_id as appointment_disruption_cycle_id,
           a.disruption_cycle_id
      from public.appointment_notifications n
      join public.appointments a on a.id = n.appointment_id
      left join public.doctors d on d.slug = a.doctor
     where (n.status = 'pending'
          or (n.status = 'sending' and n.claimed_at < v_now - interval '10 minutes'))
       and n.scheduled_for <= v_now
       and (n.next_retry_at is null or n.next_retry_at <= v_now)
       and (
             (n.type = 'reminder' and a.status in ('pending', 'confirmed')
               and a.deposit_payment_state not in ('awaiting_payment', 'paused_for_disruption'))
          or (n.type = 'feedback_request' and a.status = 'completed')
          or (n.type = 'schedule_disruption' and a.status = 'reschedule_required'
              and n.disruption_cycle_id = a.disruption_cycle_id)
          or (n.type = 'schedule_disruption_correction' and a.status = 'confirmed'
              and n.disruption_cycle_id = a.disruption_cycle_id)
          or (n.type in ('deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request')
              and a.status = 'pending' and a.deposit_payment_state = 'awaiting_payment'
              and a.deposit_due_at > v_now)
          or (n.type = 'deposit_approved' and a.deposit_payment_state = 'approved')
          or (n.type = 'deposit_rejected' and a.deposit_payment_state = 'rejected')
          or (n.type = 'deposit_expired' and a.deposit_payment_state = 'expired')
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
    elsif r.type = 'schedule_disruption_correction' then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'disruption_cycle_id', r.disruption_cycle_id,
        'appointment_phone', r.appointment_phone, 'patient_name', r.patient_full_name,
        'booking_reference', r.booking_reference,
        'doctor', jsonb_build_object('slug', r.doctor_slug, 'name_ar', r.doctor_name_ar, 'name_en', r.doctor_name_en),
        'visit_time_local', to_char(r.visit_start at time zone 'Africa/Cairo', 'YYYY-MM-DD HH12:MI AM'),
        'patient_message', 'لم يعد موعدك متأثرًا. يُرجى الاحتفاظ بموعدك الأصلي.'));
    elsif r.type = 'deposit_review_request' then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'booking_reference', r.booking_reference, 'patient_name', r.patient_full_name,
        'doctor', jsonb_build_object('slug', r.doctor_slug, 'name_ar', r.doctor_name_ar, 'name_en', r.doctor_name_en),
        'deposit_amount_egp', r.deposit_amount_egp, 'deposit_due_at', r.deposit_due_at));
    elsif r.type in ('deposit_payment_instructions', 'deposit_payment_reminder') then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'booking_reference', r.booking_reference,
        'appointment_phone', r.appointment_phone, 'patient_name', r.patient_full_name,
        'deposit_amount_egp', r.deposit_amount_egp, 'deposit_due_at', r.deposit_due_at,
        'payment_method_name', r.payment_method_name_snapshot,
        'payment_method_account', r.payment_method_account_snapshot,
        'payment_instructions_ar', r.payment_instructions_ar_snapshot,
        'payment_instructions_en', r.payment_instructions_en_snapshot));
    else
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'booking_reference', r.booking_reference,
        'appointment_phone', r.appointment_phone, 'patient_name', r.patient_full_name,
        'deposit_amount_egp', r.deposit_amount_egp));
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'code', null, 'items', v_items);
end;
$$;
revoke execute on function public.claim_appointment_notifications(integer, uuid[], timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_appointment_notifications(integer, uuid[], timestamptz)
  to service_role;
