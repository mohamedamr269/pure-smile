-- Keep deposit-pending patient messages in the notification outbox and emit
-- one durable appointment webhook event only after deposit approval.

alter table public.appointment_webhook_events
  drop constraint if exists appointment_webhook_events_event_type_check;
alter table public.appointment_webhook_events
  add constraint appointment_webhook_events_event_type_check
  check (event_type in (
    'appointment.rescheduled', 'appointment.cancelled', 'appointment.confirmed'
  ));
alter table public.appointment_webhook_events
  add column if not exists deposit_payment_cycle_id uuid,
  add column if not exists claimed_at timestamptz;

-- A worker from the previous handler may have left an event in processing
-- without a lease timestamp. Give it a fresh lease so it cannot stay stuck.
update public.appointment_webhook_events
   set claimed_at = clock_timestamp()
 where status = 'processing' and claimed_at is null;

create index if not exists appointment_webhook_events_processing_lease_idx
  on public.appointment_webhook_events (claimed_at)
  where status = 'processing';

create unique index if not exists appointment_webhook_events_deposit_confirmed_once_idx
  on public.appointment_webhook_events (appointment_id, deposit_payment_cycle_id)
  where event_type = 'appointment.confirmed' and deposit_payment_cycle_id is not null;

-- Deposit instructions may retain an encrypted bearer-link only while the
-- delivery is pending/sending. The raw token never reaches Postgres.
alter table public.appointment_notifications
  drop constraint if exists appointment_notifications_disruption_cycle_shape;
alter table public.appointment_notifications
  add constraint appointment_notifications_disruption_cycle_shape check (
    (type in ('reminder', 'feedback_request')
      and disruption_cycle_id is null and deposit_payment_cycle_id is null
      and self_service_token_hash is null and self_service_token_envelope is null)
    or (type = 'deposit_payment_instructions'
      and disruption_cycle_id is null and deposit_payment_cycle_id is not null
      and ((self_service_token_hash is null and self_service_token_envelope is null)
        or (self_service_token_hash is not null and self_service_token_envelope is not null)))
    or (type in ('deposit_payment_reminder', 'deposit_review_request', 'deposit_approved',
                 'deposit_rejected', 'deposit_expired')
      and disruption_cycle_id is null and deposit_payment_cycle_id is not null
      and self_service_token_hash is null and self_service_token_envelope is null)
    or (type = 'schedule_disruption' and disruption_cycle_id is not null
      and deposit_payment_cycle_id is null
      and ((self_service_token_hash is null and self_service_token_envelope is null)
        or (self_service_token_hash is not null and self_service_token_envelope is not null)
        or (self_service_token_hash is not null and self_service_token_envelope is null
            and status in ('sent', 'cancelled'))))
    or (type = 'schedule_disruption_correction' and disruption_cycle_id is not null
      and deposit_payment_cycle_id is null
      and self_service_token_hash is null and self_service_token_envelope is null)
  );

-- Service-role-only token storage. Lock the appointment before the queue row,
-- matching deposit review and schedule-transition lock order.
create or replace function public.store_deposit_payment_notification_link(
  p_notification_id uuid,
  p_token_hash text,
  p_token_envelope text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_appointment_id uuid;
  v_appointment public.appointments%rowtype;
  v_notification public.appointment_notifications%rowtype;
  v_token_appointment_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_notification_id is null
     or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_token_envelope is null or length(p_token_envelope) > 2048
     or p_token_envelope !~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_link');
  end if;

  select n.appointment_id into v_appointment_id
    from public.appointment_notifications n where n.id = p_notification_id;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  select * into v_appointment from public.appointments a
   where a.id = v_appointment_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  select * into v_notification from public.appointment_notifications n
   where n.id = p_notification_id for update;
  if not found or v_notification.type <> 'deposit_payment_instructions'
     or v_notification.status <> 'sending' then
    return jsonb_build_object('ok', false, 'code', 'not_claimed');
  end if;
  if v_appointment.status <> 'pending'
     or v_appointment.deposit_payment_state <> 'awaiting_payment'
     or v_appointment.deposit_payment_cycle_id is distinct from v_notification.deposit_payment_cycle_id then
    return jsonb_build_object('ok', false, 'code', 'non_deliverable');
  end if;
  if v_notification.self_service_token_envelope is not null then
    return jsonb_build_object('ok', true, 'code', null,
      'token_envelope', v_notification.self_service_token_envelope);
  end if;

  insert into public.appointment_access_tokens (appointment_id, token_hash, is_primary)
  values (v_appointment.id, p_token_hash, false)
  on conflict (token_hash) do nothing;
  select t.appointment_id into v_token_appointment_id
    from public.appointment_access_tokens t where t.token_hash = p_token_hash;
  if v_token_appointment_id is distinct from v_appointment.id then
    return jsonb_build_object('ok', false, 'code', 'token_conflict');
  end if;

  update public.appointment_notifications
     set self_service_token_hash = p_token_hash,
         self_service_token_envelope = p_token_envelope,
         updated_at = clock_timestamp()
   where id = p_notification_id;
  return jsonb_build_object('ok', true, 'code', null, 'token_envelope', p_token_envelope);
end;
$$;
revoke execute on function public.store_deposit_payment_notification_link(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.store_deposit_payment_notification_link(uuid, text, text)
  to service_role;

-- Remove temporary ciphertext and its queue-local hash once instructions
-- have been acknowledged; the hashed access token remains valid for the patient.
create or replace function public.clear_deposit_instruction_link_after_send()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.type = 'deposit_payment_instructions' and new.status = 'sent'
     and (new.self_service_token_hash is not null or new.self_service_token_envelope is not null) then
    update public.appointment_notifications
       set self_service_token_hash = null,
           self_service_token_envelope = null,
           updated_at = clock_timestamp()
     where id = new.id;
  end if;
  return new;
end;
$$;
revoke execute on function public.clear_deposit_instruction_link_after_send() from public, anon, authenticated;
drop trigger if exists appointment_notifications_clear_deposit_link_after_send on public.appointment_notifications;
create trigger appointment_notifications_clear_deposit_link_after_send
  after update of status on public.appointment_notifications
  for each row when (new.type = 'deposit_payment_instructions' and new.status = 'sent')
  execute function public.clear_deposit_instruction_link_after_send();

-- The deposit queue owns rejection/expiry messages, so those transitions do
-- not also produce a generic appointment.cancelled webhook.
drop trigger if exists appointments_queue_change_webhook on public.appointments;
create trigger appointments_queue_change_webhook
  after update of status, starts_at on public.appointments
  for each row
  when (
    (new.status = 'cancelled' and old.status is distinct from 'cancelled'
      and coalesce(new.deposit_payment_state, '') not in ('rejected', 'expired'))
    or (new.starts_at is distinct from old.starts_at and new.status <> 'cancelled')
  )
  execute function public.queue_appointment_change_webhook();

-- Transactional confirmation outbox. The notification queue's deposit_approved
-- row is only a wake-up/retry signal; notification-delivery sends this event
-- through appointment-webhook and never returns it as a WhatsApp message.
create or replace function public.queue_deposit_confirmation_webhook()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_services jsonb;
  v_service jsonb;
  v_doctor jsonb;
  v_event_key text;
  v_payload jsonb;
begin
  if old.status is distinct from 'pending' or new.status is distinct from 'confirmed'
     or old.deposit_payment_state is null
     or old.deposit_payment_state not in ('awaiting_payment', 'paused_for_disruption')
     or new.deposit_payment_state is distinct from 'approved'
     or new.deposit_payment_cycle_id is null then
    return new;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'slug', s.slug, 'name_ar', s.name_ar, 'name_en', s.name_en
    ) order by aps.position), '[]'::jsonb)
    into v_services
    from public.appointment_services aps
    left join public.services s on s.slug = aps.service
   where aps.appointment_id = new.id;
  if jsonb_array_length(v_services) = 0 and new.service is not null then
    select jsonb_build_object('slug', s.slug, 'name_ar', s.name_ar, 'name_en', s.name_en)
      into v_service from public.services s where s.slug = new.service;
    v_services := jsonb_build_array(coalesce(v_service, jsonb_build_object('slug', new.service)));
  end if;
  select jsonb_build_object('slug', d.slug, 'name_ar', d.name_ar, 'name_en', d.name_en)
    into v_doctor from public.doctors d where d.slug = new.doctor;
  v_doctor := coalesce(v_doctor, jsonb_build_object('slug', new.doctor));

  v_event_key := 'appointment.confirmed:' || coalesce(new.booking_reference, new.id::text)
    || ':' || new.deposit_payment_cycle_id::text;
  v_payload := jsonb_build_object(
    'event_id', v_event_key,
    'event', 'appointment.confirmed',
    'type', 'appointment.confirmed',
    'booking_reference', new.booking_reference,
    'status', 'confirmed',
    'deposit', jsonb_build_object('state', 'approved', 'amount_egp', new.deposit_amount_egp),
    'patient', jsonb_strip_nulls(jsonb_build_object(
      'name', new.full_name, 'phone', new.phone, 'email', new.email)),
    'doctor', v_doctor,
    'services', v_services,
    'schedule', jsonb_build_object(
      'starts_at', new.starts_at, 'local_date', new.appointment_date,
      'local_time', new.appointment_time, 'timezone', 'Africa/Cairo'),
    'occurred_at', clock_timestamp()
  );

  insert into public.appointment_webhook_events (
    id, appointment_id, event_type, payload, deposit_payment_cycle_id
  ) values (
    gen_random_uuid(), new.id, 'appointment.confirmed', v_payload, new.deposit_payment_cycle_id
  ) on conflict (appointment_id, deposit_payment_cycle_id)
    where event_type = 'appointment.confirmed' and deposit_payment_cycle_id is not null
    do nothing;
  return new;
end;
$$;
revoke execute on function public.queue_deposit_confirmation_webhook() from public, anon, authenticated;
drop trigger if exists appointments_queue_deposit_confirmation_webhook on public.appointments;
create trigger appointments_queue_deposit_confirmation_webhook
  after update of status, deposit_payment_state on public.appointments
  for each row execute function public.queue_deposit_confirmation_webhook();
