-- Appointment notification tracking (issue #34).
--
-- The clinic sends exactly ONE reminder and ONE feedback request per visit.
-- This migration makes that promise structural (a database row per message)
-- instead of a sender-side habit:
--
--   * `appointment_notifications` — one row per message the clinic owes a
--     patient for one appointment: type (`reminder` / `feedback_request`),
--     the scheduled time, the row's status, when it was (optionally) sent,
--     when it was created, how many delivery attempts were made, when the
--     next retry is due, and one short, business-safe last reason.
--     A unique (appointment_id, type) index makes duplicates impossible at
--     the storage layer — not by sender discipline.
--   * `sync_appointment_notifications` — an AFTER INSERT OR UPDATE trigger
--     on `appointments` that keeps the tracking rows aligned with the
--     appointment's own lifecycle. All scheduling paths (online booking,
--     staff creation, staff reschedule, self-service reschedule/cancel,
--     legacy anchoring, direct status edits) go through this one seam:
--       - Scheduling an ACTIVE anchored visit (status pending/confirmed
--         with an absolute starts_at) creates both rows: the reminder is
--         due 2 hours before the visit, the feedback request 2 hours after
--         the visit's scheduled end. Feedback tracking exists from the
--         start, but its delivery is gated on staff completion (below), so
--         a feedback request is only ever deliverable after a completed
--         visit; a reminder is only ever deliverable while the visit is
--         still active.
--       - Reschedule recomputes the PENDING rows' scheduled times inside
--         the same transaction as the appointment change (already-sent rows
--         keep their sent history untouched; in-flight rows are not
--         re-timed). No assumed duration/buffer: unanchored rows track
--         nothing until they are anchored.
--       - Cancellation makes every still-pending or in-flight row
--         non-deliverable (status `cancelled` with a reason) while a row
--         already marked `sent` keeps its sent time and scheduled time —
--         the sent history is preserved verbatim. Completion revokes only
--         the pre-visit reminder; the feedback request stays owed.
--       - A staff action that re-activates a previously cancelled/completed
--         visit (staff_reschedule re-confirms cancelled visits) revives the
--         revoked rows as pending again; their times are recomputed from
--         the visit's schedule.
--   * `claim_appointment_notifications` / `report_appointment_notification`
--     — the atomic worker seam for the delivery program. A worker CLAIMS
--     due rows (row-locked, SKIP LOCKED, with attempt counting and a lease
--     so a crashed worker's in-flight rows are recovered after 10 minutes)
--     and then REPORTS each claim's outcome: success stamps sent_at;
--     failure de-schedules a retry with a stepped backoff until
--     `p_max_attempts` is reached (status `failed`). Deliverability rules
--     (reminder ⇔ active visit; feedback ⇔ completed visit) live inside
--     claim, so no sender can deliver out of gate even if it never checks
--     the appointment status. An optional `p_appointment_ids` scope lets a
--     caller claim only named visits (isolated test runs, batch tooling);
--     the production worker calls it unscoped.
--
-- No patient-visible surface changes: the reminder/feedback delivery
-- program itself is a separate worker deployment, not part of this tracking
-- schema.

-- ---------------------------------------------------------------------------
-- Tracking table
-- ---------------------------------------------------------------------------
create table if not exists public.appointment_notifications (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  type text not null check (type in ('reminder', 'feedback_request')),
  scheduled_for timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'cancelled', 'failed')),
  sent_at timestamptz,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  next_retry_at timestamptz,
  -- One short, business-safe diagnostic reason ('appointment_cancelled',
  -- 'no_email_on_file', 'send_failed', ...). Never raw error text and never
  -- patient data: the delivery contract caps the length and strips control
  -- characters on every write.
  last_reason text,
  -- Set while a worker holds the claim (a 10-minute lease): after the lease
  -- expires a crashed worker's row is claimable again.
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Exactly one reminder and one feedback request per appointment, ever.
  unique (appointment_id, type)
);

-- sent_at is the sent evidence: a row cannot claim to be sent without it.
alter table public.appointment_notifications
  add constraint appointment_notifications_sent_requires_sent_at
  check (status <> 'sent' or sent_at is not null);

alter table public.appointment_notifications enable row level security;

-- The tracking rows are staffing/operations data: anonymous visitors get
-- nothing. Staff members may read them (a future staff panel may show a
-- visit's pending messages); every write stays inside the server-owned
-- trigger and the service-role worker seam.
revoke all on table public.appointment_notifications from anon, authenticated;
grant all on table public.appointment_notifications to service_role;
grant select on table public.appointment_notifications to authenticated;

drop policy if exists "Staff can read appointment notifications" on public.appointment_notifications;
create policy "Staff can read appointment notifications"
  on public.appointment_notifications for select to authenticated
  using (public.is_staff());

-- ---------------------------------------------------------------------------
-- Lifecycle trigger: keeps the two tracking rows aligned with the visit
-- ---------------------------------------------------------------------------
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
  v_active := new.status in ('pending', 'confirmed');
  v_was_active := tg_op = 'UPDATE' and old.status in ('pending', 'confirmed');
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
revoke execute on function public.sync_appointment_notifications() from public, anon, authenticated;

drop trigger if exists appointments_sync_notifications on public.appointments;
create trigger appointments_sync_notifications
  after insert or update on public.appointments
  for each row
  execute function public.sync_appointment_notifications();

-- Backfill every already-anchored active visit through the very same seam
-- (touch-only updates, the pattern the schema's other backfills use): the
-- trigger computes both owed rows per appointment from its stored schedule.
do $$
begin
  update public.appointments
     set starts_at = starts_at
   where starts_at is not null
     and duration_minutes is not null
     and status in ('pending', 'confirmed');
end;
$$;

-- Backfilled appointments that have already started must not generate a
-- catch-up reminder. Keep their feedback request (still gated on completion),
-- but mark the obsolete reminder as non-deliverable before a worker can claim
-- it.
update public.appointment_notifications n
   set status = 'cancelled',
       last_reason = 'appointment_already_started',
       updated_at = now()
  from public.appointments a
 where a.id = n.appointment_id
   and a.status in ('pending', 'confirmed')
   and a.starts_at <= now()
   and n.type = 'reminder'
   and n.status = 'pending';

-- ---------------------------------------------------------------------------
-- Worker seam: atomic claim + delivery report
-- ---------------------------------------------------------------------------
create or replace function public.claim_appointment_notifications(
  p_limit integer default 50,
  -- Optional scope: claim only the named appointments' rows. The production
  -- worker leaves this null (claims everything due); isolated test runs and
  -- batch tooling use it to stay surgical.
  p_appointment_ids uuid[] default null,
  -- Simulation clock for tests/dry runs; production passes nothing.
  p_now timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_limit int := coalesce(p_limit, 50);
  v_items jsonb := '[]'::jsonb;
  r record;
begin
  if v_limit < 1 then v_limit := 1; end if;
  if v_limit > 100 then v_limit := 100; end if;

  -- If a worker missed the pre-visit window, expire the reminder instead
  -- of sending a stale message after the appointment has started.
  update public.appointment_notifications n
     set status = 'cancelled',
         last_reason = 'appointment_already_started',
         updated_at = v_now
    from public.appointments a
   where a.id = n.appointment_id
     and a.status in ('pending', 'confirmed')
     and a.starts_at <= v_now
     and n.type = 'reminder'
     and n.status = 'pending';

  for r in
    select n.*, a.status as appointment_status, a.email as appointment_email,
           a.phone as appointment_phone,
           a.full_name as patient_full_name, a.starts_at as visit_start,
           a.ends_at as visit_end
      from public.appointment_notifications n
      join public.appointments a on a.id = n.appointment_id
     where (
             n.status = 'pending'
          or (n.status = 'sending' and n.claimed_at < v_now - interval '10 minutes')
           )
       -- Due (the overdue window is the trigger; a future-scheduled retry
       -- holds the row back until its next_retry_at).
       and n.scheduled_for <= v_now
       and (n.next_retry_at is null or n.next_retry_at <= v_now)
       -- Deliverability gates: a reminder is deliverable only while the
       -- visit is still active; a feedback request only for a completed
       -- visit. The gate lives here so no sender can bypass it.
       and (
             (n.type = 'reminder' and a.status in ('pending', 'confirmed'))
          or (n.type = 'feedback_request' and a.status = 'completed')
           )
       and (p_appointment_ids is null or a.id = any(p_appointment_ids))
     order by n.scheduled_for, n.id
     limit v_limit
     for update of n skip locked
  loop
    update public.appointment_notifications
       set status = 'sending',
           claimed_at = v_now,
           attempt_count = attempt_count + 1,
           next_retry_at = null,
           updated_at = v_now
     where id = r.id;

    v_items := v_items || jsonb_build_object(
      'id', r.id,
      'appointment_id', r.appointment_id,
      'type', r.type,
      'scheduled_for', r.scheduled_for,
      'attempt_count', r.attempt_count + 1,
      'appointment_email', r.appointment_email,
      'appointment_phone', r.appointment_phone,
      'patient_name', r.patient_full_name,
      'visit_start', r.visit_start,
      'visit_end', r.visit_end
    );
  end loop;

  return jsonb_build_object('ok', true, 'code', null, 'items', v_items);
end;
$$;

create or replace function public.report_appointment_notification(
  p_notification_id uuid,
  p_ok boolean default true,
  p_reason text default null,
  -- Attempts exhausted => the row is failed and stops being claimed.
  p_max_attempts integer default 5,
  p_now timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_reason text;
  v_attempts int;
  v_row public.appointment_notifications%rowtype;
begin
  -- Persist only known business reason codes. A sender may receive provider
  -- errors containing phone numbers, e-mail addresses, or message bodies; do
  -- not store those raw diagnostics in the database.
  v_reason := case lower(btrim(coalesce(p_reason, '')))
    when 'no_email_on_file' then 'no_email_on_file'
    when 'no_phone_on_file' then 'no_phone_on_file'
    when 'recipient_unreachable' then 'recipient_unreachable'
    when 'provider_unavailable' then 'provider_unavailable'
    when 'provider_rejected' then 'provider_rejected'
    when 'send_timeout' then 'send_timeout'
    when 'rate_limited' then 'rate_limited'
    when 'delivery_configuration_missing' then 'delivery_configuration_missing'
    when 'send_failed' then 'send_failed'
    else null
  end;

  select * into v_row
    from public.appointment_notifications
   where id = p_notification_id
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if v_row.status = 'cancelled' then
    return jsonb_build_object('ok', false, 'code', 'non_deliverable',
      'notification', jsonb_build_object(
        'id', v_row.id, 'status', v_row.status, 'attempt_count', v_row.attempt_count));
  end if;
  if v_row.status is distinct from 'sending' then
    return jsonb_build_object('ok', false, 'code', 'not_claimed',
      'notification', jsonb_build_object(
        'id', v_row.id, 'status', v_row.status, 'attempt_count', v_row.attempt_count));
  end if;
  v_attempts := v_row.attempt_count;  if coalesce(p_ok, true) then
    update public.appointment_notifications
       set status = 'sent',
           sent_at = v_now,
           claimed_at = null,
           next_retry_at = null,
           last_reason = v_reason,
           updated_at = v_now
     where id = p_notification_id;
    return jsonb_build_object('ok', true, 'code', null,
      'notification', jsonb_build_object(
        'id', p_notification_id, 'status', 'sent', 'sent_at', v_now,
        'attempt_count', v_attempts, 'next_retry_at', null));
  end if;

  if v_attempts >= coalesce(p_max_attempts, 5) then
    update public.appointment_notifications
       set status = 'failed',
           claimed_at = null,
           next_retry_at = null,
           last_reason = v_reason,
           updated_at = v_now
     where id = p_notification_id;
    return jsonb_build_object('ok', true, 'code', null,
      'notification', jsonb_build_object(
        'id', p_notification_id, 'status', 'failed', 'sent_at', null,
        'attempt_count', v_attempts, 'next_retry_at', null));
  end if;

  update public.appointment_notifications
     set status = 'pending',
         claimed_at = null,
         next_retry_at = v_now
                        + (least(60, 5 * (2 ^ greatest(v_attempts - 1, 0))) * interval '1 minute'),
         last_reason = v_reason,
         updated_at = v_now
   where id = p_notification_id;
  return jsonb_build_object('ok', true, 'code', null,
    'notification', jsonb_build_object(
      'id', p_notification_id, 'status', 'pending', 'sent_at', null,
      'attempt_count', v_attempts,
      'next_retry_at', v_now + (least(60, 5 * (2 ^ greatest(v_attempts - 1, 0))) * interval '1 minute')));
end;
$$;

-- Both RPCs are the delivery program's service-role seam: anon and direct
-- panel identities never claim or report anything.
revoke execute on function public.claim_appointment_notifications(integer, uuid[], timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_appointment_notifications(integer, uuid[], timestamptz)
  to service_role;

revoke execute on function public.report_appointment_notification(uuid, boolean, text, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function public.report_appointment_notification(uuid, boolean, text, integer, timestamptz)
  to service_role;
