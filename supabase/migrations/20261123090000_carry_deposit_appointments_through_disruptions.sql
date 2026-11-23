-- Issue #222: preserve deposit terms and collected money when a patient
-- chooses a replacement doctor after a schedule disruption.

alter table public.appointments
  add column if not exists deposit_payment_cycle_id uuid not null default gen_random_uuid(),
  add column if not exists deposit_paused_due_at timestamptz,
  add column if not exists deposit_total_required_egp numeric(12,2) not null default 0
    check (deposit_total_required_egp >= 0),
  add column if not exists deposit_credit_applied_egp numeric(12,2) not null default 0
    check (deposit_credit_applied_egp >= 0),
  add column if not exists deposit_unapplied_credit_egp numeric(12,2) not null default 0
    check (deposit_unapplied_credit_egp >= 0);

update public.appointments
   set deposit_total_required_egp = deposit_amount_egp
 where deposit_total_required_egp = 0 and deposit_amount_egp > 0;

comment on column public.appointments.deposit_payment_cycle_id is
  'Opaque identity for one accepted deposit quote; stale payment-review callbacks must match it.';
comment on column public.appointments.deposit_paused_due_at is
  'Original due time retained for audit while schedule disruption pauses an unpaid deposit.';
comment on column public.appointments.deposit_credit_applied_egp is
  'Previously collected deposit money applied to the current replacement quote; never counted as new income.';
comment on column public.appointments.deposit_unapplied_credit_egp is
  'Previously collected surplus held for manual settlement; never refunded automatically.';

create table if not exists public.appointment_quote_snapshots (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments(id) on delete restrict,
  version integer not null check (version > 0),
  source text not null check (source in ('booking', 'schedule_replacement')),
  disruption_cycle_id uuid,
  doctor_slug text not null,
  total_price_egp numeric(12,2) not null check (total_price_egp >= 0),
  total_deposit_egp numeric(12,2) not null check (total_deposit_egp >= 0),
  services jsonb not null check (jsonb_typeof(services) = 'array' and jsonb_array_length(services) > 0),
  accepted_at timestamptz not null default clock_timestamp(),
  unique (appointment_id, version)
);
alter table public.appointment_quote_snapshots enable row level security;
revoke all on table public.appointment_quote_snapshots from public, anon, authenticated;
grant select, insert, delete on table public.appointment_quote_snapshots to service_role;

create table if not exists public.appointment_deposit_reconciliations (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid not null references public.appointments(id) on delete restrict,
  disruption_cycle_id uuid not null,
  old_payment_cycle_id uuid not null,
  new_payment_cycle_id uuid not null,
  old_doctor_slug text not null,
  new_doctor_slug text not null,
  old_total_price_egp numeric(12,2) not null check (old_total_price_egp >= 0),
  new_total_price_egp numeric(12,2) not null check (new_total_price_egp >= 0),
  new_total_deposit_egp numeric(12,2) not null check (new_total_deposit_egp >= 0),
  collected_before_egp numeric(12,2) not null check (collected_before_egp >= 0),
  applied_credit_egp numeric(12,2) not null check (applied_credit_egp >= 0),
  unapplied_credit_egp numeric(12,2) not null check (unapplied_credit_egp >= 0),
  additional_due_egp numeric(12,2) not null check (additional_due_egp >= 0),
  state text not null check (state in ('awaiting_payment', 'credit_applied', 'manual_settlement')),
  created_at timestamptz not null default clock_timestamp(),
  unique (appointment_id, disruption_cycle_id),
  unique (new_payment_cycle_id)
);
create index if not exists appointment_deposit_reconciliation_manual_idx
  on public.appointment_deposit_reconciliations (created_at, appointment_id)
  where unapplied_credit_egp > 0;
alter table public.appointment_deposit_reconciliations enable row level security;
revoke all on table public.appointment_deposit_reconciliations from public, anon, authenticated;
grant select, insert, update, delete on table public.appointment_deposit_reconciliations to service_role;

-- Preserve the first accepted quote before allowing a replacement quote to
-- become the current appointment_services snapshot.
insert into public.appointment_quote_snapshots (
  appointment_id, version, source, doctor_slug, total_price_egp,
  total_deposit_egp, services
)
select a.id, 1, 'booking', a.doctor, a.total_price_egp,
       greatest(a.deposit_total_required_egp, a.deposit_amount_egp),
       jsonb_agg(jsonb_build_object(
         'service', i.service, 'position', i.position,
         'duration_minutes', i.duration_minutes, 'buffer_minutes', i.buffer_minutes,
         'price_egp', i.price_egp,
         'deposit_percentage', i.deposit_percentage_snapshot,
         'deposit_amount_egp', i.deposit_amount_egp
       ) order by i.position, i.service)
  from public.appointments a
  join public.appointment_services i on i.appointment_id = a.id
 where a.total_price_egp is not null
 group by a.id, a.doctor, a.total_price_egp, a.deposit_total_required_egp, a.deposit_amount_egp
on conflict (appointment_id, version) do nothing;

-- Every subsequently stamped booking gets its own immutable initial quote.
alter function public.stamp_appointment_services(uuid, text[], boolean)
  rename to stamp_appointment_services_before_disruption_quotes;
revoke execute on function public.stamp_appointment_services_before_disruption_quotes(uuid, text[], boolean)
  from public, anon, authenticated;
create or replace function public.stamp_appointment_services(
  p_appointment_id uuid,
  p_services text[],
  p_stamp_prices boolean
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
  v_row record;
  v_snapshot jsonb;
  v_doctor text;
  v_total numeric(12,2);
  v_deposit numeric(12,2);
begin
  v_result := public.stamp_appointment_services_before_disruption_quotes(
    p_appointment_id, p_services, p_stamp_prices
  );
  if not p_stamp_prices or not coalesce((v_result ->> 'ok')::boolean, false) then
    return v_result;
  end if;
  select a.doctor, a.total_price_egp, a.deposit_total_required_egp
    into v_doctor, v_total, v_deposit from public.appointments a where a.id = p_appointment_id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'service', i.service, 'position', i.position,
    'duration_minutes', i.duration_minutes, 'buffer_minutes', i.buffer_minutes,
    'price_egp', i.price_egp,
    'deposit_percentage', i.deposit_percentage_snapshot,
    'deposit_amount_egp', i.deposit_amount_egp
  ) order by i.position, i.service), '[]'::jsonb)
    into v_snapshot from public.appointment_services i where i.appointment_id = p_appointment_id;
  if v_total is not null and jsonb_array_length(v_snapshot) > 0 then
    insert into public.appointment_quote_snapshots (
      appointment_id, version, source, doctor_slug, total_price_egp, total_deposit_egp, services
    ) values (
      p_appointment_id,
      coalesce((select max(q.version) + 1 from public.appointment_quote_snapshots q where q.appointment_id = p_appointment_id), 1),
      'booking', v_doctor, v_total, coalesce(v_deposit, 0), v_snapshot
    ) on conflict (appointment_id, version) do nothing;
  end if;
  return v_result;
end;
$$;
revoke execute on function public.stamp_appointment_services(uuid, text[], boolean) from public, anon, authenticated;

alter table public.appointment_deposit_reviews
  add column if not exists deposit_payment_cycle_id uuid;
update public.appointment_deposit_reviews r
   set deposit_payment_cycle_id = a.deposit_payment_cycle_id
  from public.appointments a
 where a.id = r.appointment_id and r.deposit_payment_cycle_id is null;
alter table public.appointment_deposit_reviews
  alter column deposit_payment_cycle_id set not null;
alter table public.appointment_deposit_reviews
  drop constraint if exists appointment_deposit_reviews_outcome_check;
alter table public.appointment_deposit_reviews
  add constraint appointment_deposit_reviews_outcome_check check (outcome in (
    'approved', 'rejected', 'expired', 'replayed', 'conflict',
    'paused_for_disruption', 'not_reviewable', 'stale_payment_cycle'
  ));
drop index if exists public.appointment_deposit_reviews_replay_idx;
create unique index appointment_deposit_reviews_replay_idx
  on public.appointment_deposit_reviews (
    appointment_id, deposit_payment_cycle_id, decision, channel, actor_identity, outcome
  );

alter table public.clinic_finance_entries
  add column if not exists deposit_payment_cycle_id uuid;
update public.clinic_finance_entries f
   set deposit_payment_cycle_id = a.deposit_payment_cycle_id
  from public.appointments a
 where a.id = f.appointment_id and f.category = 'appointment_deposit'
   and f.deposit_payment_cycle_id is null;
drop index if exists public.clinic_finance_entries_appointment_deposit_idx;
create unique index clinic_finance_entries_appointment_deposit_idx
  on public.clinic_finance_entries (appointment_id, deposit_payment_cycle_id)
  where kind = 'revenue' and category = 'appointment_deposit'
    and appointment_id is not null and deposit_payment_cycle_id is not null;

alter table public.appointment_notifications
  add column if not exists deposit_payment_cycle_id uuid;
update public.appointment_notifications n
   set deposit_payment_cycle_id = a.deposit_payment_cycle_id
  from public.appointments a
 where a.id = n.appointment_id and n.type like 'deposit_%'
   and n.deposit_payment_cycle_id is null;
alter table public.appointment_notifications
  drop constraint if exists appointment_notifications_disruption_cycle_shape;
alter table public.appointment_notifications
  add constraint appointment_notifications_disruption_cycle_shape check (
    (type in ('reminder', 'feedback_request')
      and disruption_cycle_id is null and deposit_payment_cycle_id is null
      and self_service_token_hash is null and self_service_token_envelope is null)
    or (type in ('deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request',
                 'deposit_approved', 'deposit_rejected', 'deposit_expired')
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
drop index if exists public.appointment_notifications_deposit_once_idx;
create unique index appointment_notifications_deposit_once_idx
  on public.appointment_notifications (appointment_id, type, deposit_payment_cycle_id)
  where type in ('deposit_payment_instructions', 'deposit_payment_reminder',
    'deposit_review_request', 'deposit_approved', 'deposit_rejected', 'deposit_expired');

create or replace function public.sync_appointment_deposit_total()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.deposit_payment_state = 'awaiting_payment'
     and new.deposit_total_required_egp = 0
     and new.deposit_amount_egp > 0 then
    new.deposit_total_required_egp := new.deposit_amount_egp;
  end if;
  return new;
end;
$$;
drop trigger if exists appointments_sync_deposit_total on public.appointments;
create trigger appointments_sync_deposit_total
  before insert or update of deposit_payment_state, deposit_amount_egp, deposit_total_required_egp
  on public.appointments for each row execute function public.sync_appointment_deposit_total();

-- Stamp omitted cycle ids for trusted legacy system writers (expiry and the
-- original #220 finance writer); public callers cannot insert these tables.
create or replace function public.stamp_deposit_payment_cycle()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.deposit_payment_cycle_id is null then
    select a.deposit_payment_cycle_id into new.deposit_payment_cycle_id
      from public.appointments a where a.id = new.appointment_id;
  end if;
  return new;
end;
$$;
revoke execute on function public.stamp_deposit_payment_cycle() from public, anon, authenticated;
drop trigger if exists appointment_deposit_reviews_stamp_cycle on public.appointment_deposit_reviews;
create trigger appointment_deposit_reviews_stamp_cycle
  before insert on public.appointment_deposit_reviews for each row
  execute function public.stamp_deposit_payment_cycle();
drop trigger if exists clinic_finance_entries_stamp_deposit_cycle on public.clinic_finance_entries;
create trigger clinic_finance_entries_stamp_deposit_cycle
  before insert on public.clinic_finance_entries for each row
  when (new.category = 'appointment_deposit' and new.appointment_id is not null)
  execute function public.stamp_deposit_payment_cycle();
drop trigger if exists appointment_notifications_stamp_deposit_cycle on public.appointment_notifications;
create trigger appointment_notifications_stamp_deposit_cycle
  before insert on public.appointment_notifications for each row
  when (new.type like 'deposit_%')
  execute function public.stamp_deposit_payment_cycle();

-- The status constraint on awaiting_payment requires pending. Pause the
-- payment atomically in the same BEFORE trigger that marks the appointment
-- disrupted; preserve the previous due time and keep approved income intact.
create or replace function public.assign_appointment_disruption_cycle()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.status in ('pending', 'confirmed') and new.status = 'reschedule_required' then
    new.disruption_cycle_id := gen_random_uuid();
    if old.deposit_payment_state = 'awaiting_payment' then
      new.deposit_paused_due_at := old.deposit_due_at;
      new.deposit_due_at := null;
      new.deposit_payment_state := 'paused_for_disruption';
    end if;
  elsif old.status = 'reschedule_required' and new.status = 'confirmed'
        and current_setting('app.schedule_disruption_resolution', true) = 'exception_restore'
        and old.deposit_payment_state = 'paused_for_disruption' then
    -- Restoring the original slot is not a silent payment approval. Give the
    -- patient a fresh hour and a fresh cycle so an old callback cannot apply.
    new.status := 'pending';
    new.deposit_payment_state := 'awaiting_payment';
    new.deposit_due_at := clock_timestamp() + interval '1 hour';
    new.deposit_paused_due_at := null;
    new.deposit_payment_cycle_id := gen_random_uuid();
  end if;
  return new;
end;
$$;
revoke execute on function public.assign_appointment_disruption_cycle() from public, anon, authenticated;

create or replace function public.sync_deposit_notification_events()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_now timestamptz := clock_timestamp();
begin
  if tg_op = 'INSERT' then
    if new.status = 'pending' and new.deposit_payment_state = 'awaiting_payment'
       and new.deposit_amount_egp > 0 and new.deposit_due_at is not null then
      insert into public.appointment_notifications
        (appointment_id, type, deposit_payment_cycle_id, scheduled_for)
      values
        (new.id, 'deposit_payment_instructions', new.deposit_payment_cycle_id, coalesce(new.created_at, v_now)),
        (new.id, 'deposit_payment_reminder', new.deposit_payment_cycle_id, coalesce(new.created_at, v_now) + interval '30 minutes'),
        (new.id, 'deposit_review_request', new.deposit_payment_cycle_id, coalesce(new.created_at, v_now))
      on conflict do nothing;
    end if;
    return new;
  end if;

  if new.deposit_payment_cycle_id is distinct from old.deposit_payment_cycle_id then
    update public.appointment_notifications
       set status = 'cancelled', last_reason = 'deposit_cycle_replaced',
           claimed_at = null, next_retry_at = null, updated_at = v_now
     where appointment_id = new.id and deposit_payment_cycle_id = old.deposit_payment_cycle_id
       and type like 'deposit_%' and status in ('pending', 'sending', 'failed');
  end if;

  if new.status = 'pending' and new.deposit_payment_state = 'awaiting_payment'
     and new.deposit_amount_egp > 0 and new.deposit_due_at is not null
     and (old.deposit_payment_state is distinct from 'awaiting_payment'
       or new.deposit_payment_cycle_id is distinct from old.deposit_payment_cycle_id) then
    insert into public.appointment_notifications
      (appointment_id, type, deposit_payment_cycle_id, scheduled_for)
    values
      (new.id, 'deposit_payment_instructions', new.deposit_payment_cycle_id, v_now),
      (new.id, 'deposit_payment_reminder', new.deposit_payment_cycle_id, new.deposit_due_at - interval '30 minutes'),
      (new.id, 'deposit_review_request', new.deposit_payment_cycle_id, v_now)
    on conflict do nothing;
  end if;

  if old.deposit_payment_state is distinct from new.deposit_payment_state
     and old.deposit_payment_state in ('awaiting_payment', 'paused_for_disruption') then
    if new.deposit_payment_state in ('approved', 'rejected', 'expired', 'cancelled') then
      update public.appointment_notifications
         set status = 'cancelled', last_reason = 'deposit_state_terminal', updated_at = v_now
       where appointment_id = new.id and deposit_payment_cycle_id = old.deposit_payment_cycle_id
         and type in ('deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request')
         and status in ('pending', 'sending');
      if new.deposit_payment_state in ('rejected', 'expired')
         or (new.deposit_payment_state = 'approved' and new.deposit_amount_egp > 0) then
        insert into public.appointment_notifications
          (appointment_id, type, deposit_payment_cycle_id, scheduled_for)
        values (new.id, 'deposit_' || new.deposit_payment_state,
          new.deposit_payment_cycle_id, v_now)
        on conflict do nothing;
      end if;
    elsif new.deposit_payment_state = 'paused_for_disruption' then
      update public.appointment_notifications
         set status = 'cancelled', last_reason = 'deposit_paused_for_disruption',
             claimed_at = null, next_retry_at = null, updated_at = v_now
       where appointment_id = new.id and deposit_payment_cycle_id = old.deposit_payment_cycle_id
         and type in ('deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request')
         and status in ('pending', 'sending', 'failed');
    end if;
  elsif new.status = 'cancelled' and old.status is distinct from 'cancelled' then
    update public.appointment_notifications
       set status = 'cancelled', last_reason = 'appointment_cancelled', updated_at = v_now
     where appointment_id = new.id and deposit_payment_cycle_id = old.deposit_payment_cycle_id
       and type in ('deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request')
       and status in ('pending', 'sending');
  end if;

  if new.deposit_payment_state = 'awaiting_payment'
     and new.deposit_due_at is distinct from old.deposit_due_at then
    update public.appointment_notifications
       set scheduled_for = new.deposit_due_at - interval '30 minutes',
           next_retry_at = null, last_reason = null, status = 'pending', updated_at = v_now
     where appointment_id = new.id and deposit_payment_cycle_id = new.deposit_payment_cycle_id
       and type = 'deposit_payment_reminder' and status in ('pending', 'sending', 'cancelled');
  end if;
  return new;
end;
$$;
revoke execute on function public.sync_deposit_notification_events() from public, anon, authenticated;

create or replace function public.expire_deposit_pending_appointments(p_limit integer default 100)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 100), 500));
  v_now timestamptz;
  v_row record;
  v_expired integer := 0;
begin
  for v_row in
    select a.id, a.booking_reference, a.deposit_amount_egp, a.deposit_due_at,
           a.deposit_payment_cycle_id
      from public.appointments a
     where a.status = 'pending' and a.deposit_payment_state = 'awaiting_payment'
       and a.deposit_due_at <= clock_timestamp()
     order by a.deposit_due_at, a.id limit v_limit for update of a skip locked
  loop
    v_now := clock_timestamp();
    if v_row.deposit_due_at > v_now then continue; end if;
    update public.appointments set status = 'cancelled', deposit_payment_state = 'expired'
     where id = v_row.id and status = 'pending' and deposit_payment_state = 'awaiting_payment'
       and deposit_payment_cycle_id = v_row.deposit_payment_cycle_id;
    if found then
      delete from public.appointment_access_tokens where appointment_id = v_row.id;
      delete from public.appointment_sessions where appointment_id = v_row.id;
      insert into public.appointment_deposit_reviews (
        appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
        actor_identity, outcome, deposit_amount_egp, reviewed_at
      ) values (
        v_row.id, v_row.booking_reference, v_row.deposit_payment_cycle_id,
        'expired', 'system', 'system:deposit-deadline', 'expired', v_row.deposit_amount_egp, v_now
      ) on conflict do nothing;
      v_expired := v_expired + 1;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'expired_count', v_expired);
end;
$$;
revoke execute on function public.expire_deposit_pending_appointments(integer) from public, anon, authenticated;
grant execute on function public.expire_deposit_pending_appointments(integer) to service_role;

-- Replacement is a single locked transition: re-quote, verify availability,
-- require explicit acceptance, allocate already-collected deposits, update
-- the current visit snapshot, and start a new payment cycle if money remains.
create or replace function public.self_service_accept_disrupted_replacement(
  p_token text,
  p_doctor text,
  p_start timestamptz,
  p_accepted_total_price_egp numeric,
  p_accepted_deposit_egp numeric,
  p_session_token text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text;
  v_id uuid;
  v_appointment public.appointments%rowtype;
  v_services text[];
  v_quote jsonb;
  v_slots jsonb;
  v_items jsonb;
  v_item record;
  v_total numeric(12,2);
  v_total_deposit numeric(12,2);
  v_total_minutes integer;
  v_collected numeric(12,2);
  v_available_credit numeric(12,2);
  v_applied numeric(12,2);
  v_surplus numeric(12,2);
  v_due numeric(12,2);
  v_due_at timestamptz;
  v_payment_state text;
  v_new_status text;
  v_cycle uuid := gen_random_uuid();
  v_cairo timestamp;
  v_snapshot jsonb;
  v_version integer;
  v_recon_state text;
begin
  delete from public.appointment_sessions where expires_at < now();
  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');
  if p_session_token is not null then
    select a.id into v_id from public.appointments a
      join public.appointment_sessions ss on ss.appointment_id = a.id
     where ss.token_hash = v_hash and ss.expires_at > now();
  else
    select a.id into v_id from public.appointments a
      join public.appointment_access_tokens t on t.appointment_id = a.id
     where t.token_hash = v_hash;
  end if;
  if v_id is null then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;

  select * into v_appointment from public.appointments where id = v_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_appointment.status <> 'reschedule_required'
     or v_appointment.deposit_payment_state not in ('paused_for_disruption', 'approved') then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  if v_appointment.starts_at is null or v_appointment.starts_at <= clock_timestamp() then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;
  if p_start is null or p_doctor is null then return jsonb_build_object('ok', false, 'code', 'unavailable'); end if;
  if p_session_token is not null then perform set_config('app.change_authorization_hash', v_hash, true); end if;

  select coalesce(array_agg(i.service order by i.position, i.service), array[v_appointment.service])
    into v_services from public.appointment_services i where i.appointment_id = v_id;
  if coalesce(array_length(v_services, 1), 0) = 0 then v_services := array[v_appointment.service]; end if;

  perform 1 from public.doctors d where d.slug = p_doctor and d.is_active for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'unavailable'); end if;
  perform public.lock_catalog_pricing_rows(p_doctor, v_services);
  v_quote := public.booking_price_quote(p_doctor, v_services);
  if not coalesce((v_quote ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_quote ->> 'code', 'items', v_quote -> 'items');
  end if;
  if coalesce((v_quote ->> 'deposit_configured')::boolean, false) is not true then
    return jsonb_build_object('ok', false, 'code', 'deposit_not_configured',
      'items', v_quote -> 'items', 'total_price_egp', v_quote -> 'total_price_egp');
  end if;
  v_total := (v_quote ->> 'total_price_egp')::numeric(12,2);
  v_total_deposit := coalesce((v_quote ->> 'total_deposit_egp')::numeric, 0)::numeric(12,2);
  if p_accepted_total_price_egp is distinct from v_total
     or p_accepted_deposit_egp is distinct from v_total_deposit then
    return jsonb_build_object('ok', false, 'code', 'price_changed',
      'items', v_quote -> 'items', 'total_price_egp', v_total,
      'total_deposit_egp', v_total_deposit,
      'payment_method_configured', v_quote -> 'payment_method_configured',
      'payment_method_name', v_quote -> 'payment_method_name',
      'payment_method_account', v_quote -> 'payment_method_account',
      'payment_instructions_ar', v_quote -> 'payment_instructions_ar',
      'payment_instructions_en', v_quote -> 'payment_instructions_en');
  end if;

  v_cairo := p_start at time zone 'Africa/Cairo';
  v_slots := public.available_slots(p_doctor, v_services, v_cairo::date);
  if not coalesce((v_slots ->> 'ok')::boolean, false)
     or not exists (
       select 1 from jsonb_array_elements(coalesce(v_slots -> 'slots', '[]'::jsonb)) slot
        where (slot ->> 'start')::timestamptz = p_start
     ) then
    return jsonb_build_object('ok', false, 'code', coalesce(v_slots ->> 'code', 'conflict'));
  end if;

  select coalesce(sum(f.amount), 0)::numeric(12,2) into v_collected
    from public.clinic_finance_entries f
   where f.appointment_id = v_id and f.kind = 'revenue' and f.category = 'appointment_deposit';
  -- An applied deposit is still money held by the clinic for this patient's
  -- appointment. It is not consumed when the quote changes, so carry the full
  -- collected balance through every replacement cycle.
  v_available_credit := v_collected;
  v_applied := least(v_available_credit, v_total_deposit)::numeric(12,2);
  v_surplus := greatest(v_available_credit - v_total_deposit, 0)::numeric(12,2);
  v_due := greatest(v_total_deposit - v_applied, 0)::numeric(12,2);
  if v_due > 0 and coalesce((v_quote ->> 'payment_method_configured')::boolean, false) is not true then
    return jsonb_build_object('ok', false, 'code', 'payment_method_not_configured');
  end if;
  if v_due > 0 then
    v_payment_state := 'awaiting_payment'; v_new_status := 'pending';
    v_due_at := clock_timestamp() + interval '1 hour'; v_recon_state := 'awaiting_payment';
  elsif v_available_credit > 0 then
    v_payment_state := 'approved'; v_new_status := 'confirmed';
    v_due_at := null; v_recon_state := case when v_surplus > 0 then 'manual_settlement' else 'credit_applied' end;
  elsif v_total_deposit = 0 then
    v_payment_state := 'not_required'; v_new_status := 'confirmed';
    v_due_at := null; v_recon_state := 'credit_applied';
  else
    v_payment_state := 'awaiting_payment'; v_new_status := 'pending';
    v_due_at := clock_timestamp() + interval '1 hour'; v_recon_state := 'awaiting_payment';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'service', i.value ->> 'service', 'position', (i.value ->> 'position')::integer,
    'duration_minutes', (i.value ->> 'duration_minutes')::integer,
    'buffer_minutes', (i.value ->> 'buffer_minutes')::integer,
    'price_egp', (i.value ->> 'price_egp')::numeric,
    'deposit_percentage', (i.value ->> 'deposit_percentage')::numeric,
    'deposit_amount_egp', (i.value ->> 'deposit_amount_egp')::numeric
  ) order by (i.value ->> 'position')::integer), '[]'::jsonb),
  coalesce(sum((i.value ->> 'duration_minutes')::integer + (i.value ->> 'buffer_minutes')::integer), 0)
    into v_snapshot, v_total_minutes from jsonb_array_elements(v_quote -> 'items') i(value);

  insert into public.appointment_deposit_reconciliations (
    appointment_id, disruption_cycle_id, old_payment_cycle_id, new_payment_cycle_id,
    old_doctor_slug, new_doctor_slug, old_total_price_egp, new_total_price_egp,
    new_total_deposit_egp, collected_before_egp, applied_credit_egp,
    unapplied_credit_egp, additional_due_egp, state
  ) values (
    v_id, v_appointment.disruption_cycle_id, v_appointment.deposit_payment_cycle_id, v_cycle,
    v_appointment.doctor, p_doctor, coalesce(v_appointment.total_price_egp, 0), v_total,
    v_total_deposit, v_available_credit, v_applied, v_surplus, v_due, v_recon_state
  );

  select coalesce(max(q.version), 0) + 1 into v_version
    from public.appointment_quote_snapshots q where q.appointment_id = v_id;
  insert into public.appointment_quote_snapshots (
    appointment_id, version, source, disruption_cycle_id, doctor_slug,
    total_price_egp, total_deposit_egp, services
  ) values (
    v_id, v_version, 'schedule_replacement', v_appointment.disruption_cycle_id,
    p_doctor, v_total, v_total_deposit, v_snapshot
  );

  delete from public.appointment_services where appointment_id = v_id;
  for v_item in select * from jsonb_to_recordset(v_snapshot)
    as x(service text, position integer, duration_minutes integer, buffer_minutes integer,
         price_egp numeric, deposit_percentage numeric, deposit_amount_egp numeric)
  loop
    insert into public.appointment_services (
      appointment_id, service, position, duration_minutes, buffer_minutes, price_egp,
      deposit_percentage_snapshot, deposit_amount_egp
    ) values (
      v_id, v_item.service, v_item.position, v_item.duration_minutes, v_item.buffer_minutes,
      v_item.price_egp, v_item.deposit_percentage, v_item.deposit_amount_egp
    );
  end loop;

  update public.appointments
     set doctor = p_doctor,
         service = v_services[1],
         starts_at = p_start,
         ends_at = p_start + (v_total_minutes * interval '1 minute'),
         appointment_date = v_cairo::date,
         appointment_time = to_char(v_cairo, 'HH12:MI AM'),
         duration_minutes = (select sum((x.value ->> 'duration_minutes')::integer)
           from jsonb_array_elements(v_quote -> 'items') x(value)),
         buffer_minutes = (select sum((x.value ->> 'buffer_minutes')::integer)
           from jsonb_array_elements(v_quote -> 'items') x(value)),
         total_price_egp = v_total,
         status = v_new_status,
         deposit_payment_state = v_payment_state,
         deposit_payment_cycle_id = v_cycle,
         deposit_amount_egp = v_due,
         deposit_total_required_egp = v_total_deposit,
         deposit_credit_applied_egp = v_applied,
         deposit_unapplied_credit_egp = v_surplus,
         deposit_due_at = v_due_at,
         deposit_paused_due_at = null,
         payment_method_name_snapshot = case when v_due > 0 then v_quote ->> 'payment_method_name' else null end,
         payment_method_account_snapshot = case when v_due > 0 then v_quote ->> 'payment_method_account' else null end,
         payment_instructions_ar_snapshot = case when v_due > 0 then v_quote ->> 'payment_instructions_ar' else null end,
         payment_instructions_en_snapshot = case when v_due > 0 then v_quote ->> 'payment_instructions_en' else null end
   where id = v_id and status = 'reschedule_required';
  if not found then raise exception 'replacement appointment changed while locked'; end if;

  return jsonb_build_object(
    'ok', true, 'code', null, 'id', v_id, 'booking_reference', v_appointment.booking_reference,
    'status', v_new_status, 'doctor', p_doctor, 'starts_at', p_start,
    'total_price_egp', v_total, 'deposit_total_required_egp', v_total_deposit,
    'deposit_payment_state', v_payment_state, 'deposit_payment_cycle_id', v_cycle,
    'deposit_amount_egp', v_due, 'deposit_credit_applied_egp', v_applied,
    'deposit_unapplied_credit_egp', v_surplus, 'deposit_due_at', v_due_at,
    'payment_method_name', case when v_due > 0 then v_quote ->> 'payment_method_name' else null end,
    'payment_method_account', case when v_due > 0 then v_quote ->> 'payment_method_account' else null end,
    'payment_instructions_ar', case when v_due > 0 then v_quote ->> 'payment_instructions_ar' else null end,
    'payment_instructions_en', case when v_due > 0 then v_quote ->> 'payment_instructions_en' else null end
  );
end;
$$;
revoke execute on function public.self_service_accept_disrupted_replacement(text, text, timestamptz, numeric, numeric, text)
  from public;
grant execute on function public.self_service_accept_disrupted_replacement(text, text, timestamptz, numeric, numeric, text)
  to anon, authenticated;

-- The exception reconciliation path restores an untouched paused booking to
-- pending with a new deadline; the schedule notice trigger treats that as a
-- normal restoration for correction/cancellation purposes.
create or replace function public.queue_appointment_disruption_notice()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_notice_status text;
  v_notice_attempt_count integer;
  v_token_hash text;
  v_is_exception_restore boolean := current_setting('app.schedule_disruption_resolution', true) = 'exception_restore';
begin
  if old.status in ('pending', 'confirmed') and new.status = 'reschedule_required' then
    insert into public.appointment_notifications (appointment_id, type, disruption_cycle_id, scheduled_for)
    values (new.id, 'schedule_disruption', new.disruption_cycle_id, now())
    on conflict (appointment_id, type, disruption_cycle_id)
      where type in ('schedule_disruption', 'schedule_disruption_correction') do nothing;
    return new;
  end if;
  if old.status = 'reschedule_required' and new.status in ('pending', 'confirmed', 'cancelled') then
    select n.status, n.attempt_count, n.self_service_token_hash
      into v_notice_status, v_notice_attempt_count, v_token_hash
      from public.appointment_notifications n
     where n.appointment_id = new.id and n.type = 'schedule_disruption'
       and n.disruption_cycle_id = old.disruption_cycle_id for update;
    if v_is_exception_restore and new.status in ('pending', 'confirmed') then
      if v_notice_status in ('sent', 'sending', 'failed')
         or (v_notice_status = 'pending' and coalesce(v_notice_attempt_count, 0) > 0) then
        insert into public.appointment_notifications (appointment_id, type, disruption_cycle_id, scheduled_for)
        values (new.id, 'schedule_disruption_correction', old.disruption_cycle_id, now())
        on conflict (appointment_id, type, disruption_cycle_id)
          where type in ('schedule_disruption', 'schedule_disruption_correction') do nothing;
      elsif v_notice_status = 'pending' and coalesce(v_notice_attempt_count, 0) = 0 and v_token_hash is not null then
        delete from public.appointment_access_tokens where appointment_id = new.id and token_hash = v_token_hash;
      end if;
      update public.appointment_notifications
         set status = 'cancelled', last_reason = 'appointment_restored',
             self_service_token_envelope = null,
             self_service_token_hash = case when v_notice_status in ('sending', 'failed')
               or (v_notice_status = 'pending' and coalesce(v_notice_attempt_count, 0) > 0)
               then self_service_token_hash else null end,
             claimed_at = null, next_retry_at = null, updated_at = now()
       where appointment_id = new.id and disruption_cycle_id = old.disruption_cycle_id
         and type = 'schedule_disruption' and status in ('pending', 'sending', 'failed');
    else
      if v_notice_status = 'pending' and coalesce(v_notice_attempt_count, 0) = 0 and v_token_hash is not null then
        delete from public.appointment_access_tokens where appointment_id = new.id and token_hash = v_token_hash;
      end if;
      update public.appointment_notifications
         set status = 'cancelled', last_reason = case when new.status = 'cancelled'
               then 'appointment_cancelled' else 'appointment_resolved' end,
             self_service_token_envelope = null,
             self_service_token_hash = case when status = 'sending' then self_service_token_hash else null end,
             claimed_at = null, next_retry_at = null, updated_at = now()
       where appointment_id = new.id and disruption_cycle_id = old.disruption_cycle_id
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
  after update of status on public.appointments for each row
  when ((old.status in ('pending', 'confirmed') and new.status = 'reschedule_required')
     or (old.status = 'reschedule_required' and new.status in ('pending', 'confirmed', 'cancelled')))
  execute function public.queue_appointment_disruption_notice();

create or replace function public.restore_unaffected_disrupted_appointments(p_doctor text, p_date date)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_row record;
  v_restored integer := 0;
  v_day_start timestamptz := p_date::timestamp at time zone 'Africa/Cairo';
  v_day_end timestamptz := (p_date + 1)::timestamp at time zone 'Africa/Cairo';
  v_after_status text;
begin
  for v_row in
    select a.id, a.deposit_payment_state from public.appointments a
     where a.doctor = p_doctor and a.status = 'reschedule_required'
       and a.starts_at < v_day_end and a.ends_at > v_day_start
     order by a.id for update
  loop
    if not public.appointment_has_schedule_disruption(v_row.id) then
      perform set_config('app.schedule_disruption_resolution', 'exception_restore', true);
      update public.appointments set status = 'confirmed'
       where id = v_row.id and status = 'reschedule_required';
      if found then
        select status into v_after_status from public.appointments where id = v_row.id;
        v_restored := v_restored + 1;
        perform public.admin_record_changes(
          'schedule_exception.restore_appointments', 'appointment', v_row.id::text,
          jsonb_build_array(jsonb_build_object(
            'field', 'status', 'before', 'reschedule_required', 'after', v_after_status,
            'deposit_payment_state', case when v_row.deposit_payment_state = 'paused_for_disruption'
              then 'awaiting_payment' else v_row.deposit_payment_state end)));
      end if;
    end if;
  end loop;
  return v_restored;
end;
$$;
revoke execute on function public.restore_unaffected_disrupted_appointments(text, date) from public, anon, authenticated;

-- Staff review sees only the current payment cycle; a decision copied from an
-- old group message cannot approve a different replacement quote.
create or replace function public.staff_deposit_review_queue(p_limit integer default 50)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_rows jsonb; v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
begin
  if not public.is_staff() then return jsonb_build_object('ok', false, 'code', 'forbidden', 'items', '[]'::jsonb); end if;
  select coalesce(jsonb_agg(q.item order by q.deposit_due_at, q.appointment_id), '[]'::jsonb)
    into v_rows from (
      select jsonb_build_object(
        'appointment_id', a.id, 'booking_reference', a.booking_reference,
        'patient_name', a.full_name, 'patient_phone', a.phone,
        'doctor', a.doctor, 'doctor_name_ar', d.name_ar, 'doctor_name_en', d.name_en,
        'service', a.service, 'service_name_ar', s.name_ar, 'service_name_en', s.name_en,
        'visit_starts_at', a.starts_at, 'appointment_status', a.status,
        'deposit_payment_state', a.deposit_payment_state,
        'deposit_payment_cycle_id', a.deposit_payment_cycle_id,
        'deposit_amount_egp', a.deposit_amount_egp,
        'deposit_total_required_egp', a.deposit_total_required_egp,
        'deposit_credit_applied_egp', a.deposit_credit_applied_egp,
        'deposit_unapplied_credit_egp', a.deposit_unapplied_credit_egp,
        'deposit_due_at', a.deposit_due_at
      ) as item, a.deposit_due_at, a.id as appointment_id
        from public.appointments a left join public.doctors d on d.slug = a.doctor
        left join public.services s on s.slug = a.service
       where a.status = 'pending' and a.deposit_payment_state = 'awaiting_payment'
       order by a.deposit_due_at, a.id limit v_limit
    ) q;
  return jsonb_build_object('ok', true, 'code', null, 'items', v_rows);
end;
$$;
revoke execute on function public.staff_deposit_review_queue(integer) from public, anon;
grant execute on function public.staff_deposit_review_queue(integer) to authenticated;

create or replace function public.staff_deposit_reconciliation_queue(p_limit integer default 50)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_rows jsonb; v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
begin
  if not public.is_staff() then return jsonb_build_object('ok', false, 'code', 'forbidden', 'items', '[]'::jsonb); end if;
  select coalesce(jsonb_agg(q.item order by q.created_at desc), '[]'::jsonb) into v_rows
    from (
      select jsonb_build_object(
        'appointment_id', r.appointment_id, 'booking_reference', a.booking_reference,
        'patient_name', a.full_name, 'patient_phone', a.phone,
        'old_doctor', r.old_doctor_slug, 'new_doctor', r.new_doctor_slug,
        'collected_before_egp', r.collected_before_egp,
        'applied_credit_egp', r.applied_credit_egp,
        'unapplied_credit_egp', r.unapplied_credit_egp,
        'additional_due_egp', r.additional_due_egp,
        'state', r.state, 'created_at', r.created_at
      ) as item, r.created_at
        from public.appointment_deposit_reconciliations r
        join public.appointments a on a.id = r.appointment_id
       where r.unapplied_credit_egp > 0 and r.state = 'manual_settlement'
       order by r.created_at desc limit v_limit
    ) q;
  return jsonb_build_object('ok', true, 'code', null, 'items', v_rows);
end;
$$;
revoke execute on function public.staff_deposit_reconciliation_queue(integer) from public, anon;
grant execute on function public.staff_deposit_reconciliation_queue(integer) to authenticated;

alter function public.self_service_get(text, text) rename to self_service_get_before_disruption_deposit;
revoke execute on function public.self_service_get_before_disruption_deposit(text, text) from public, anon, authenticated;
create or replace function public.self_service_get(p_token text, p_session_token text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_appointment jsonb;
  v_data record;
  v_id uuid;
begin
  v_result := public.self_service_get_before_disruption_deposit(p_token, p_session_token);
  if not coalesce((v_result ->> 'ok')::boolean, false) then return v_result; end if;
  v_appointment := v_result -> 'appointment';
  v_id := (v_appointment ->> 'id')::uuid;
  select a.deposit_payment_state, a.deposit_payment_cycle_id, a.deposit_amount_egp,
         a.deposit_total_required_egp, a.deposit_credit_applied_egp,
         a.deposit_unapplied_credit_egp, a.deposit_due_at, a.deposit_paused_due_at,
         a.payment_method_name_snapshot, a.payment_method_account_snapshot,
         a.payment_instructions_ar_snapshot, a.payment_instructions_en_snapshot
    into v_data from public.appointments a where a.id = v_id;
  return jsonb_set(v_result, '{appointment}', v_appointment || jsonb_build_object(
    'deposit_payment_state', v_data.deposit_payment_state,
    'deposit_payment_cycle_id', v_data.deposit_payment_cycle_id,
    'deposit_amount_egp', v_data.deposit_amount_egp,
    'deposit_total_required_egp', v_data.deposit_total_required_egp,
    'deposit_credit_applied_egp', v_data.deposit_credit_applied_egp,
    'deposit_unapplied_credit_egp', v_data.deposit_unapplied_credit_egp,
    'deposit_due_at', v_data.deposit_due_at, 'deposit_paused_due_at', v_data.deposit_paused_due_at,
    'payment_method_name', v_data.payment_method_name_snapshot,
    'payment_method_account', v_data.payment_method_account_snapshot,
    'payment_instructions_ar', v_data.payment_instructions_ar_snapshot,
    'payment_instructions_en', v_data.payment_instructions_en_snapshot,
    'cancellable', case when v_data.deposit_payment_state in ('awaiting_payment', 'paused_for_disruption')
      then (v_appointment ->> 'status') in ('pending', 'reschedule_required')
      else coalesce((v_appointment ->> 'cancellable')::boolean, false) end
  ));
end;
$$;
revoke execute on function public.self_service_get(text, text) from public;
grant execute on function public.self_service_get(text, text) to anon, authenticated;

-- Record cycle identity in every review and ledger write. The prior function
-- is kept private only for rollback diagnostics; callers must use the cycle.
alter function public.review_appointment_deposit(text, text, text, text)
  rename to review_appointment_deposit_before_cycles;
revoke execute on function public.review_appointment_deposit_before_cycles(text, text, text, text)
  from public, anon, authenticated, service_role;
create or replace function public.review_appointment_deposit(
  p_booking_reference text,
  p_decision text,
  p_channel text default 'staff',
  p_actor_identity text default null,
  p_deposit_payment_cycle_id uuid default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor text;
  v_appointment public.appointments%rowtype;
  v_terminal public.appointment_deposit_reviews%rowtype;
  v_finance_entry_id uuid;
  v_now timestamptz;
  v_outcome text;
begin
  if p_channel not in ('staff', 'n8n') then return jsonb_build_object('ok', false, 'code', 'invalid_channel'); end if;
  if p_decision not in ('approved', 'rejected') then return jsonb_build_object('ok', false, 'code', 'invalid_decision'); end if;
  if p_channel = 'staff' then
    if not public.is_staff() or auth.uid() is null then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
    v_actor := auth.uid()::text;
  else
    if auth.role() is distinct from 'service_role' then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
    v_actor := nullif(btrim(coalesce(p_actor_identity, '')), '');
    if v_actor is null or length(v_actor) > 160 or v_actor ~ '[[:cntrl:]]' then
      return jsonb_build_object('ok', false, 'code', 'invalid_reviewer_identity');
    end if;
  end if;
  if p_booking_reference is null or p_booking_reference !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_booking_reference');
  end if;
  if p_deposit_payment_cycle_id is null then return jsonb_build_object('ok', false, 'code', 'payment_cycle_required'); end if;

  select * into v_appointment from public.appointments
   where booking_reference = p_booking_reference for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  v_now := clock_timestamp();
  if p_deposit_payment_cycle_id is distinct from v_appointment.deposit_payment_cycle_id then
    if v_appointment.deposit_amount_egp > 0 then
      insert into public.appointment_deposit_reviews (
        appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
        actor_identity, outcome, deposit_amount_egp
      ) values (
        v_appointment.id, v_appointment.booking_reference, p_deposit_payment_cycle_id,
        p_decision, p_channel, v_actor, 'stale_payment_cycle', v_appointment.deposit_amount_egp
      ) on conflict do nothing;
    end if;
    return jsonb_build_object('ok', false, 'code', 'stale_payment_cycle',
      'deposit_payment_cycle_id', v_appointment.deposit_payment_cycle_id);
  end if;
  if v_appointment.deposit_amount_egp <= 0 then return jsonb_build_object('ok', false, 'code', 'not_reviewable'); end if;

  select * into v_terminal from public.appointment_deposit_reviews r
   where r.appointment_id = v_appointment.id
     and r.deposit_payment_cycle_id = v_appointment.deposit_payment_cycle_id
     and r.outcome in ('approved', 'rejected', 'expired')
   order by r.reviewed_at, r.id limit 1;
  if found then
    if v_terminal.decision = 'expired' then
      insert into public.appointment_deposit_reviews (
        appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
        actor_identity, outcome, deposit_amount_egp
      ) values (v_appointment.id, v_appointment.booking_reference, v_appointment.deposit_payment_cycle_id,
        p_decision, p_channel, v_actor, 'expired', v_appointment.deposit_amount_egp) on conflict do nothing;
      return jsonb_build_object('ok', false, 'code', 'expired', 'outcome', 'expired');
    elsif v_terminal.decision = p_decision then
      insert into public.appointment_deposit_reviews (
        appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
        actor_identity, outcome, deposit_amount_egp
      ) values (v_appointment.id, v_appointment.booking_reference, v_appointment.deposit_payment_cycle_id,
        p_decision, p_channel, v_actor, 'replayed', v_appointment.deposit_amount_egp) on conflict do nothing;
      select id into v_finance_entry_id from public.clinic_finance_entries
       where appointment_id = v_appointment.id and deposit_payment_cycle_id = v_appointment.deposit_payment_cycle_id
         and kind = 'revenue' and category = 'appointment_deposit';
      return jsonb_build_object('ok', true, 'code', null, 'outcome', v_terminal.decision,
        'replayed', true, 'booking_reference', v_appointment.booking_reference,
        'appointment_status', v_appointment.status, 'deposit_payment_state', v_appointment.deposit_payment_state,
        'deposit_payment_cycle_id', v_appointment.deposit_payment_cycle_id,
        'deposit_amount_egp', v_appointment.deposit_amount_egp, 'finance_entry_id', v_finance_entry_id);
    else
      insert into public.appointment_deposit_reviews (
        appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
        actor_identity, outcome, deposit_amount_egp
      ) values (v_appointment.id, v_appointment.booking_reference, v_appointment.deposit_payment_cycle_id,
        p_decision, p_channel, v_actor, 'conflict', v_appointment.deposit_amount_egp) on conflict do nothing;
      return jsonb_build_object('ok', false, 'code', 'conflicting_decision', 'outcome', 'conflict');
    end if;
  end if;

  if v_appointment.deposit_payment_state = 'awaiting_payment'
     and v_appointment.status = 'pending' and v_appointment.deposit_due_at <= v_now then
    update public.appointments set status = 'cancelled', deposit_payment_state = 'expired'
     where id = v_appointment.id;
    delete from public.appointment_access_tokens where appointment_id = v_appointment.id;
    delete from public.appointment_sessions where appointment_id = v_appointment.id;
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
      actor_identity, outcome, deposit_amount_egp
    ) values (v_appointment.id, v_appointment.booking_reference, v_appointment.deposit_payment_cycle_id,
      'expired', 'system', 'system:deposit-deadline', 'expired', v_appointment.deposit_amount_egp) on conflict do nothing;
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
      actor_identity, outcome, deposit_amount_egp
    ) values (v_appointment.id, v_appointment.booking_reference, v_appointment.deposit_payment_cycle_id,
      p_decision, p_channel, v_actor, 'expired', v_appointment.deposit_amount_egp) on conflict do nothing;
    return jsonb_build_object('ok', false, 'code', 'expired', 'outcome', 'expired');
  end if;
  if v_appointment.deposit_payment_state = 'paused_for_disruption' or v_appointment.status = 'reschedule_required' then
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
      actor_identity, outcome, deposit_amount_egp
    ) values (v_appointment.id, v_appointment.booking_reference, v_appointment.deposit_payment_cycle_id,
      p_decision, p_channel, v_actor, 'paused_for_disruption', v_appointment.deposit_amount_egp) on conflict do nothing;
    return jsonb_build_object('ok', false, 'code', 'paused_for_disruption', 'outcome', 'paused_for_disruption');
  end if;
  if v_appointment.status <> 'pending' or v_appointment.deposit_payment_state <> 'awaiting_payment'
     or v_appointment.deposit_due_at is null then
    insert into public.appointment_deposit_reviews (
      appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
      actor_identity, outcome, deposit_amount_egp
    ) values (v_appointment.id, v_appointment.booking_reference, v_appointment.deposit_payment_cycle_id,
      p_decision, p_channel, v_actor, 'not_reviewable', v_appointment.deposit_amount_egp) on conflict do nothing;
    return jsonb_build_object('ok', false, 'code', 'not_reviewable', 'outcome', 'not_reviewable');
  end if;

  if p_decision = 'approved' then
    update public.appointments set status = 'confirmed', deposit_payment_state = 'approved', deposit_due_at = null
     where id = v_appointment.id;
    insert into public.clinic_finance_entries (
      kind, amount, currency, entry_date, category, description, appointment_id, deposit_payment_cycle_id
    ) values (
      'revenue', v_appointment.deposit_amount_egp, 'EGP', (v_now at time zone 'Africa/Cairo')::date,
      'appointment_deposit', 'Approved deposit for booking ' || v_appointment.booking_reference,
      v_appointment.id, v_appointment.deposit_payment_cycle_id
    ) on conflict (appointment_id, deposit_payment_cycle_id)
      where kind = 'revenue' and category = 'appointment_deposit'
        and appointment_id is not null and deposit_payment_cycle_id is not null
      do nothing returning id into v_finance_entry_id;
    if v_finance_entry_id is null then
      select id into v_finance_entry_id from public.clinic_finance_entries
       where appointment_id = v_appointment.id and deposit_payment_cycle_id = v_appointment.deposit_payment_cycle_id
         and kind = 'revenue' and category = 'appointment_deposit';
    end if;
    v_outcome := 'approved';
  else
    update public.appointments set status = 'cancelled', deposit_payment_state = 'rejected'
     where id = v_appointment.id;
    delete from public.appointment_access_tokens where appointment_id = v_appointment.id;
    delete from public.appointment_sessions where appointment_id = v_appointment.id;
    v_outcome := 'rejected';
  end if;
  insert into public.appointment_deposit_reviews (
    appointment_id, booking_reference, deposit_payment_cycle_id, decision, channel,
    actor_identity, outcome, deposit_amount_egp
  ) values (v_appointment.id, v_appointment.booking_reference, v_appointment.deposit_payment_cycle_id,
    p_decision, p_channel, v_actor, v_outcome, v_appointment.deposit_amount_egp) on conflict do nothing;
  return jsonb_build_object('ok', true, 'code', null, 'outcome', v_outcome,
    'replayed', false, 'booking_reference', v_appointment.booking_reference,
    'appointment_status', case when p_decision = 'approved' then 'confirmed' else 'cancelled' end,
    'deposit_payment_state', p_decision, 'deposit_payment_cycle_id', v_appointment.deposit_payment_cycle_id,
    'deposit_amount_egp', v_appointment.deposit_amount_egp, 'finance_entry_id', v_finance_entry_id);
end;
$$;
revoke execute on function public.review_appointment_deposit(text, text, text, text, uuid) from public, anon;
grant execute on function public.review_appointment_deposit(text, text, text, text, uuid) to authenticated, service_role;

-- Pending notification claims include their payment cycle so n8n can carry it
-- through to the narrow review endpoint. Existing stale rows were cancelled
-- by the cycle-sync trigger above and cannot be claimed again.
create or replace function public.claim_appointment_notifications(
  p_limit integer default 50,
  p_appointment_ids uuid[] default null,
  p_now timestamptz default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_items jsonb := '[]'::jsonb;
  r record;
begin
  if auth.role() is distinct from 'service_role' then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'items', '[]'::jsonb);
  end if;
  perform public.expire_deposit_pending_appointments(100);
  update public.appointment_notifications n set status = 'cancelled',
    last_reason = 'deposit_cycle_already_expired', updated_at = v_now
   from public.appointments a where a.id = n.appointment_id
     and a.deposit_payment_state = 'expired' and n.type like 'deposit_%'
     and not (n.type = 'deposit_expired' and n.deposit_payment_cycle_id = a.deposit_payment_cycle_id)
     and n.status = 'pending';
  update public.appointment_notifications n set status = 'cancelled',
    last_reason = 'appointment_already_started', updated_at = v_now
   from public.appointments a where a.id = n.appointment_id and a.status in ('pending', 'confirmed')
     and a.starts_at <= v_now and n.type = 'reminder' and n.status = 'pending';
  for r in
    select n.*, a.status as appointment_status, a.deposit_payment_state,
      a.email as appointment_email, a.phone as appointment_phone, a.full_name as patient_full_name,
      a.starts_at as visit_start, a.ends_at as visit_end, a.booking_reference,
      a.deposit_amount_egp, a.deposit_due_at, a.payment_method_name_snapshot,
      a.payment_method_account_snapshot, a.payment_instructions_ar_snapshot,
      a.payment_instructions_en_snapshot, a.doctor as doctor_slug,
      d.name_ar as doctor_name_ar, d.name_en as doctor_name_en,
      a.disruption_cycle_id as appointment_disruption_cycle_id
      from public.appointment_notifications n join public.appointments a on a.id = n.appointment_id
      left join public.doctors d on d.slug = a.doctor
     where (n.status = 'pending' or (n.status = 'sending' and n.claimed_at < v_now - interval '10 minutes'))
       and n.scheduled_for <= v_now and (n.next_retry_at is null or n.next_retry_at <= v_now)
       and (
         (n.type = 'reminder' and a.status in ('pending', 'confirmed')
           and a.deposit_payment_state not in ('awaiting_payment', 'paused_for_disruption'))
         or (n.type = 'feedback_request' and a.status = 'completed')
         or (n.type = 'schedule_disruption' and a.status = 'reschedule_required'
           and n.disruption_cycle_id = a.disruption_cycle_id)
         or (n.type = 'schedule_disruption_correction' and a.status in ('pending', 'confirmed')
           and n.disruption_cycle_id = a.disruption_cycle_id)
         or (n.type in ('deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request')
           and ((a.status = 'pending' and a.deposit_payment_state = 'awaiting_payment'
             and a.deposit_due_at > v_now) or
             (n.type = 'deposit_payment_instructions' and a.status = 'reschedule_required'
               and a.deposit_payment_state = 'paused_for_disruption'))
           and n.deposit_payment_cycle_id = a.deposit_payment_cycle_id)
         or (n.type = 'deposit_approved' and a.deposit_payment_state = 'approved'
           and n.deposit_payment_cycle_id = a.deposit_payment_cycle_id)
         or (n.type = 'deposit_rejected' and a.deposit_payment_state = 'rejected'
           and n.deposit_payment_cycle_id = a.deposit_payment_cycle_id)
         or (n.type = 'deposit_expired' and a.deposit_payment_state = 'expired'
           and n.deposit_payment_cycle_id = a.deposit_payment_cycle_id)
       ) and (p_appointment_ids is null or a.id = any(p_appointment_ids))
     order by n.scheduled_for, n.id limit v_limit for update of n skip locked
  loop
    update public.appointment_notifications set status = 'sending', claimed_at = v_now,
      attempt_count = attempt_count + 1, next_retry_at = null, updated_at = v_now where id = r.id;
    if r.type in ('reminder', 'feedback_request') then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'scheduled_for', r.scheduled_for, 'attempt_count', r.attempt_count + 1,
        'appointment_email', r.appointment_email, 'appointment_phone', r.appointment_phone,
        'patient_name', r.patient_full_name, 'visit_start', r.visit_start, 'visit_end', r.visit_end));
    elsif r.type = 'schedule_disruption' then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'disruption_cycle_id', r.disruption_cycle_id, 'appointment_phone', r.appointment_phone,
        'patient_name', r.patient_full_name, 'booking_reference', r.booking_reference,
        'doctor', jsonb_build_object('slug', r.doctor_slug, 'name_ar', r.doctor_name_ar, 'name_en', r.doctor_name_en),
        'visit_time_local', to_char(r.visit_start at time zone 'Africa/Cairo', 'YYYY-MM-DD HH12:MI AM'),
        'patient_message', 'نعتذر، طبيبك غير متاح في موعدك الحالي. استخدم الرابط الآمن لاختيار موعد بديل.',
        'self_service_token_envelope', r.self_service_token_envelope));
    elsif r.type = 'schedule_disruption_correction' then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'disruption_cycle_id', r.disruption_cycle_id, 'appointment_phone', r.appointment_phone,
        'patient_name', r.patient_full_name, 'booking_reference', r.booking_reference,
        'doctor', jsonb_build_object('slug', r.doctor_slug, 'name_ar', r.doctor_name_ar, 'name_en', r.doctor_name_en),
        'visit_time_local', to_char(r.visit_start at time zone 'Africa/Cairo', 'YYYY-MM-DD HH12:MI AM'),
        'patient_message', 'لم يعد موعدك متأثرًا. يُرجى الاحتفاظ بموعدك الأصلي.'));
    elsif r.type = 'deposit_review_request' then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'deposit_payment_cycle_id', r.deposit_payment_cycle_id,
        'booking_reference', r.booking_reference, 'patient_name', r.patient_full_name,
        'doctor', jsonb_build_object('slug', r.doctor_slug, 'name_ar', r.doctor_name_ar, 'name_en', r.doctor_name_en),
        'deposit_amount_egp', r.deposit_amount_egp, 'deposit_due_at', r.deposit_due_at));
    elsif r.type in ('deposit_payment_instructions', 'deposit_payment_reminder') then
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'deposit_payment_cycle_id', r.deposit_payment_cycle_id,
        'booking_reference', r.booking_reference, 'appointment_phone', r.appointment_phone,
        'patient_name', r.patient_full_name, 'deposit_amount_egp', r.deposit_amount_egp,
        'deposit_due_at', r.deposit_due_at, 'payment_method_name', r.payment_method_name_snapshot,
        'payment_method_account', r.payment_method_account_snapshot,
        'payment_instructions_ar', r.payment_instructions_ar_snapshot,
        'payment_instructions_en', r.payment_instructions_en_snapshot));
    else
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'id', r.id, 'appointment_id', r.appointment_id, 'type', r.type,
        'deposit_payment_cycle_id', r.deposit_payment_cycle_id,
        'booking_reference', r.booking_reference, 'appointment_phone', r.appointment_phone,
        'patient_name', r.patient_full_name, 'deposit_amount_egp', r.deposit_amount_egp));
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'code', null, 'items', v_items);
end;
$$;
revoke execute on function public.claim_appointment_notifications(integer, uuid[], timestamptz) from public, anon, authenticated;
grant execute on function public.claim_appointment_notifications(integer, uuid[], timestamptz) to service_role;

-- Keep ADR-0005's operator-managed ledger while making its deposit handling
-- explicit: each payment cycle can add only one collected-income row.
