-- Queue immutable webhook snapshots when a confirmed visit is moved or cancelled.
-- The event table is service-role-only; patients and staff can only ask the
-- Edge Function to deliver events created by these database transitions.

create table if not exists public.appointment_webhook_events (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments(id) on delete cascade,
  event_type text not null check (event_type in ('appointment.rescheduled', 'appointment.cancelled')),
  payload jsonb not null,
  authorization_hash text,
  actor_user_id uuid,
  status text not null default 'pending' check (status in ('pending', 'processing', 'sent', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

create index if not exists appointment_webhook_events_pending_idx
  on public.appointment_webhook_events (appointment_id, created_at)
  where status in ('pending', 'failed') and attempts < 5;

alter table public.appointment_webhook_events enable row level security;
revoke all on table public.appointment_webhook_events from public, anon, authenticated;
grant select, insert, update, delete on table public.appointment_webhook_events to service_role;

create or replace function public.queue_appointment_change_webhook()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_type text;
  v_event_id uuid := gen_random_uuid();
  v_token_hash text;
  v_services jsonb;
  v_service jsonb;
  v_doctor jsonb;
  v_payload jsonb;
  v_booking_reference text;
begin
  if new.status = 'cancelled' and old.status is distinct from 'cancelled' then
    v_event_type := 'appointment.cancelled';
  elsif new.starts_at is distinct from old.starts_at then
    v_event_type := 'appointment.rescheduled';
  else
    return new;
  end if;

  select t.token_hash into v_token_hash
    from public.appointment_access_tokens t
   where t.appointment_id = new.id
   order by t.created_at desc
   limit 1;

  select coalesce(
    jsonb_agg(jsonb_build_object(
      'slug', s.slug,
      'name_en', s.name_en,
      'name_ar', s.name_ar
    ) order by aps.position),
    '[]'::jsonb
  ) into v_services
    from public.appointment_services aps
    left join public.services s on s.slug = aps.service
   where aps.appointment_id = new.id;

  if jsonb_array_length(v_services) = 0 and new.service is not null then
    select jsonb_build_object(
      'slug', s.slug,
      'name_en', s.name_en,
      'name_ar', s.name_ar
    ) into v_service
      from public.services s
     where s.slug = new.service;
    v_services := jsonb_build_array(coalesce(v_service, jsonb_build_object('slug', new.service)));
  end if;

  select jsonb_build_object(
    'slug', d.slug,
    'name_en', d.name_en,
    'name_ar', d.name_ar
  ) into v_doctor
    from public.doctors d
   where d.slug = new.doctor;
  v_doctor := coalesce(v_doctor, jsonb_build_object('slug', new.doctor));
  v_booking_reference := coalesce(new.booking_reference, new.id::text);

  v_payload := jsonb_build_object(
    'event_id', v_event_type || ':' || v_booking_reference || ':' || v_event_id::text,
    'event', v_event_type,
    'type', v_event_type,
    'booking_reference', new.booking_reference,
    'status', new.status,
    'patient', jsonb_strip_nulls(jsonb_build_object(
      'name', new.full_name,
      'phone', new.phone,
      'email', new.email
    )),
    'doctor', v_doctor,
    'services', v_services,
    'previous_schedule', jsonb_build_object(
      'starts_at', old.starts_at,
      'local_date', old.appointment_date,
      'local_time', old.appointment_time,
      'timezone', 'Africa/Cairo'
    ),
    'schedule', jsonb_build_object(
      'starts_at', new.starts_at,
      'local_date', new.appointment_date,
      'local_time', new.appointment_time,
      'timezone', 'Africa/Cairo'
    ),
    'occurred_at', clock_timestamp()
  );

  insert into public.appointment_webhook_events (
    id, appointment_id, event_type, payload, authorization_hash, actor_user_id
  ) values (
    v_event_id, new.id, v_event_type, v_payload, v_token_hash, auth.uid()
  );

  return new;
end;
$$;

revoke execute on function public.queue_appointment_change_webhook() from public, anon, authenticated;
drop trigger if exists appointments_queue_change_webhook on public.appointments;
create trigger appointments_queue_change_webhook
  after update of status, starts_at on public.appointments
  for each row
  when (
    (new.status = 'cancelled' and old.status is distinct from 'cancelled')
    or new.starts_at is distinct from old.starts_at
  )
  execute function public.queue_appointment_change_webhook();
