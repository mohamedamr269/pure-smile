-- Issue #220: atomically review deposit payments from authenticated staff or
-- the separately authenticated clinic-owned n8n boundary.

create table if not exists public.appointment_deposit_reviews (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments(id) on delete restrict,
  booking_reference text not null,
  decision text not null check (decision in ('approved', 'rejected', 'expired')),
  channel text not null check (channel in ('staff', 'n8n', 'system')),
  actor_identity text not null check (length(btrim(actor_identity)) between 1 and 160),
  outcome text not null check (outcome in (
    'approved', 'rejected', 'expired', 'replayed', 'conflict',
    'paused_for_disruption', 'not_reviewable'
  )),
  deposit_amount_egp numeric(12,2) not null check (deposit_amount_egp > 0),
  reviewed_at timestamptz not null default clock_timestamp()
);

comment on table public.appointment_deposit_reviews is
  'Append-only deposit review attempts and terminal outcomes. The staff and n8n channels share the same locked state transition.';

create index if not exists appointment_deposit_reviews_appointment_time_idx
  on public.appointment_deposit_reviews (appointment_id, reviewed_at desc);
create unique index if not exists appointment_deposit_reviews_replay_idx
  on public.appointment_deposit_reviews (appointment_id, decision, channel, actor_identity, outcome);

alter table public.appointment_deposit_reviews enable row level security;
revoke all on table public.appointment_deposit_reviews from public, anon, authenticated;
grant select, insert on table public.appointment_deposit_reviews to service_role;

-- The deposit receipt is one collected-income entry per appointment. This
-- guard protects against duplicate ledger rows even if a future writer omits
-- the appointment lock or the RPC is retried through another path.
create unique index if not exists clinic_finance_entries_appointment_deposit_idx
  on public.clinic_finance_entries (appointment_id)
  where kind = 'revenue' and category = 'appointment_deposit' and appointment_id is not null;

create or replace function public.staff_deposit_review_queue(p_limit integer default 50)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows jsonb;
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'items', '[]'::jsonb);
  end if;

  select coalesce(jsonb_agg(q.item order by q.deposit_due_at, q.appointment_id), '[]'::jsonb)
    into v_rows
    from (
      select jsonb_build_object(
        'appointment_id', a.id,
        'booking_reference', a.booking_reference,
        'patient_name', a.full_name,
        'patient_phone', a.phone,
        'doctor', a.doctor,
        'doctor_name_ar', d.name_ar,
        'doctor_name_en', d.name_en,
        'service', a.service,
        'service_name_ar', s.name_ar,
        'service_name_en', s.name_en,
        'visit_starts_at', a.starts_at,
        'appointment_status', a.status,
        'deposit_payment_state', a.deposit_payment_state,
        'deposit_amount_egp', a.deposit_amount_egp,
        'deposit_due_at', a.deposit_due_at
      ) as item,
      a.deposit_due_at,
      a.id as appointment_id
        from public.appointments a
        left join public.doctors d on d.slug = a.doctor
        left join public.services s on s.slug = a.service
       where a.status = 'pending'
         and a.deposit_payment_state = 'awaiting_payment'
       -- Include due rows until the staff explicitly reviews them. Their
       -- decision call atomically converts expiry to cancellation and reports
       -- the deadline outcome instead of making the row disappear silently.
       order by a.deposit_due_at, a.id
       limit v_limit
    ) q;

  return jsonb_build_object('ok', true, 'code', null, 'items', v_rows);
end;
$$;
revoke execute on function public.staff_deposit_review_queue(integer) from public, anon;
grant execute on function public.staff_deposit_review_queue(integer) to authenticated;

create or replace function public.review_appointment_deposit(
  p_booking_reference text,
  p_decision text,
  p_channel text default 'staff',
  p_actor_identity text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor text;
  v_appointment public.appointments%rowtype;
  v_terminal public.appointment_deposit_reviews%rowtype;
  v_finance_entry_id uuid;
  v_now timestamptz;
  v_outcome text;
begin
  if p_channel not in ('staff', 'n8n') then
    return jsonb_build_object('ok', false, 'code', 'invalid_channel');
  end if;
  if p_decision not in ('approved', 'rejected') then
    return jsonb_build_object('ok', false, 'code', 'invalid_decision');
  end if;

  if p_channel = 'staff' then
    if not public.is_staff() or auth.uid() is null then
      return jsonb_build_object('ok', false, 'code', 'forbidden');
    end if;
    v_actor := auth.uid()::text;
  else
    if auth.role() is distinct from 'service_role' then
      return jsonb_build_object('ok', false, 'code', 'forbidden');
    end if;
    v_actor := nullif(btrim(coalesce(p_actor_identity, '')), '');
    if v_actor is null or length(v_actor) > 160 or v_actor ~ '[[:cntrl:]]' then
      return jsonb_build_object('ok', false, 'code', 'invalid_reviewer_identity');
    end if;
  end if;

  if p_booking_reference is null or p_booking_reference !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_booking_reference');
  end if;

  select * into v_appointment
    from public.appointments
   where booking_reference = p_booking_reference
   for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_appointment.deposit_amount_egp <= 0 then
    return jsonb_build_object('ok', false, 'code', 'not_reviewable');
  end if;

  -- Decide replay/conflict before checking the deadline: expiry only rejects
  -- the first terminal decision. Retrying an already-approved deposit after
  -- the original deadline must remain idempotent.
  v_now := clock_timestamp();
  select * into v_terminal
    from public.appointment_deposit_reviews r
   where r.appointment_id = v_appointment.id
     and r.outcome in ('approved', 'rejected', 'expired')
   order by r.reviewed_at, r.id
   limit 1;
  if found then
    if v_terminal.decision = 'expired' then
      insert into public.appointment_deposit_reviews (
        appointment_id, booking_reference, decision, channel, actor_identity,
        outcome, deposit_amount_egp
      ) values (
        v_appointment.id, v_appointment.booking_reference, p_decision, p_channel,
        v_actor, 'expired', v_appointment.deposit_amount_egp
      ) on conflict do nothing;
      return jsonb_build_object('ok', false, 'code', 'expired', 'outcome', 'expired',
        'booking_reference', v_appointment.booking_reference,
        'appointment_status', v_appointment.status,
        'deposit_payment_state', v_appointment.deposit_payment_state);
    end if;
    if v_terminal.decision = p_decision then
      insert into public.appointment_deposit_reviews (
        appointment_id, booking_reference, decision, channel, actor_identity,
        outcome, deposit_amount_egp
      ) values (
        v_appointment.id, v_appointment.booking_reference, p_decision, p_channel,
        v_actor, 'replayed', v_appointment.deposit_amount_egp
      ) on conflict do nothing;
      select id into v_finance_entry_id from public.clinic_finance_entries
       where appointment_id = v_appointment.id and kind = 'revenue'
         and category = 'appointment_deposit';
      return jsonb_build_object('ok', true, 'code', null, 'outcome', v_terminal.decision,
        'replayed', true, 'booking_reference', v_appointment.booking_reference,
        'appointment_status', v_appointment.status,
        'deposit_payment_state', v_appointment.deposit_payment_state,
        'deposit_amount_egp', v_appointment.deposit_amount_egp,
        'finance_entry_id', v_finance_entry_id);
    end if;
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, decision, channel, actor_identity,
      outcome, deposit_amount_egp
    ) values (
      v_appointment.id, v_appointment.booking_reference, p_decision, p_channel,
      v_actor, 'conflict', v_appointment.deposit_amount_egp
    ) on conflict do nothing;
    return jsonb_build_object('ok', false, 'code', 'conflicting_decision', 'outcome', 'conflict');
  end if;

  -- Expiry wins at/after its deadline. Read the database wall clock only
  -- after the appointment lock has been acquired.
  if v_appointment.deposit_payment_state = 'awaiting_payment'
     and v_appointment.status = 'pending'
     and v_appointment.deposit_due_at <= v_now then
    update public.appointments
       set status = 'cancelled', deposit_payment_state = 'expired'
     where id = v_appointment.id;
    delete from public.appointment_access_tokens where appointment_id = v_appointment.id;
    delete from public.appointment_sessions where appointment_id = v_appointment.id;
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, decision, channel, actor_identity,
      outcome, deposit_amount_egp
    ) values (
      v_appointment.id, v_appointment.booking_reference, 'expired', 'system',
      'system:deposit-deadline', 'expired', v_appointment.deposit_amount_egp
    ) on conflict do nothing;
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, decision, channel, actor_identity,
      outcome, deposit_amount_egp
    ) values (
      v_appointment.id, v_appointment.booking_reference, p_decision, p_channel,
      v_actor, 'expired', v_appointment.deposit_amount_egp
    ) on conflict do nothing;
    return jsonb_build_object('ok', false, 'code', 'expired', 'outcome', 'expired',
      'booking_reference', v_appointment.booking_reference);
  end if;

  if v_appointment.deposit_payment_state = 'paused_for_disruption'
     or v_appointment.status = 'reschedule_required' then
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, decision, channel, actor_identity,
      outcome, deposit_amount_egp
    ) values (
      v_appointment.id, v_appointment.booking_reference, p_decision, p_channel,
      v_actor, 'paused_for_disruption', v_appointment.deposit_amount_egp
    ) on conflict do nothing;
    return jsonb_build_object('ok', false, 'code', 'paused_for_disruption', 'outcome', 'paused_for_disruption');
  end if;
  if v_appointment.status <> 'pending'
     or v_appointment.deposit_payment_state <> 'awaiting_payment'
     or v_appointment.deposit_due_at is null then
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, decision, channel, actor_identity,
      outcome, deposit_amount_egp
    ) values (
      v_appointment.id, v_appointment.booking_reference, p_decision, p_channel,
      v_actor, 'not_reviewable', v_appointment.deposit_amount_egp
    ) on conflict do nothing;
    return jsonb_build_object('ok', false, 'code', 'not_reviewable', 'outcome', 'not_reviewable');
  end if;

  if p_decision = 'approved' then
    update public.appointments
       set status = 'confirmed', deposit_payment_state = 'approved'
     where id = v_appointment.id;
    insert into public.clinic_finance_entries (
      kind, amount, currency, entry_date, category, description, appointment_id
    ) values (
      'revenue', v_appointment.deposit_amount_egp, 'EGP',
      (v_now at time zone 'Africa/Cairo')::date, 'appointment_deposit',
      'Approved deposit for booking ' || v_appointment.booking_reference,
      v_appointment.id
    ) on conflict (appointment_id)
      where kind = 'revenue' and category = 'appointment_deposit' and appointment_id is not null
      do nothing
    returning id into v_finance_entry_id;
    if v_finance_entry_id is null then
      select id into v_finance_entry_id from public.clinic_finance_entries
       where appointment_id = v_appointment.id and kind = 'revenue'
         and category = 'appointment_deposit';
    end if;
    v_outcome := 'approved';
  else
    update public.appointments
       set status = 'cancelled', deposit_payment_state = 'rejected'
     where id = v_appointment.id;
    delete from public.appointment_access_tokens where appointment_id = v_appointment.id;
    delete from public.appointment_sessions where appointment_id = v_appointment.id;
    v_outcome := 'rejected';
  end if;

  insert into public.appointment_deposit_reviews (
    appointment_id, booking_reference, decision, channel, actor_identity,
    outcome, deposit_amount_egp
  ) values (
    v_appointment.id, v_appointment.booking_reference, p_decision, p_channel,
    v_actor, v_outcome, v_appointment.deposit_amount_egp
  ) on conflict do nothing;

  return jsonb_build_object('ok', true, 'code', null, 'outcome', v_outcome,
    'replayed', false, 'booking_reference', v_appointment.booking_reference,
    'appointment_status', case when p_decision = 'approved' then 'confirmed' else 'cancelled' end,
    'deposit_payment_state', p_decision,
    'deposit_amount_egp', v_appointment.deposit_amount_egp,
    'finance_entry_id', v_finance_entry_id);
end;
$$;
revoke execute on function public.review_appointment_deposit(text, text, text, text) from public, anon;
grant execute on function public.review_appointment_deposit(text, text, text, text) to authenticated, service_role;
