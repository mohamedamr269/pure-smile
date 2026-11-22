-- Issue #219: reserve online bookings that require a deposit as pending,
-- snapshot the accepted deposit policy and payment instructions, and let the
-- patient cancel securely before payment approval.

alter table public.appointments
  add column if not exists deposit_payment_state text not null default 'not_required'
    check (deposit_payment_state in (
      'not_required', 'awaiting_payment', 'approved', 'rejected', 'expired',
      'cancelled', 'paused_for_disruption'
    )),
  add column if not exists deposit_amount_egp numeric(12,2) not null default 0
    check (deposit_amount_egp >= 0),
  add column if not exists deposit_due_at timestamptz,
  add column if not exists payment_method_name_snapshot text,
  add column if not exists payment_method_account_snapshot text,
  add column if not exists payment_instructions_ar_snapshot text,
  add column if not exists payment_instructions_en_snapshot text,
  add constraint appointments_deposit_due_state_check check (
    (deposit_payment_state = 'awaiting_payment' and status = 'pending'
      and deposit_amount_egp > 0 and deposit_due_at is not null
      and payment_method_name_snapshot is not null
      and payment_method_account_snapshot is not null)
    or deposit_payment_state <> 'awaiting_payment'
  );

alter table public.appointment_services
  add column if not exists deposit_percentage_snapshot numeric(5,2)
    check (deposit_percentage_snapshot is null or deposit_percentage_snapshot between 0 and 100),
  add column if not exists deposit_amount_egp numeric(12,2) not null default 0
    check (deposit_amount_egp >= 0);

comment on column public.appointments.deposit_payment_state is
  'Payment state independent of appointment status; pending also remains available for staff holds.';
comment on column public.appointments.deposit_due_at is
  'One-hour deposit deadline, stamped from database time at booking creation.';
comment on column public.appointments.payment_method_name_snapshot is
  'Immutable patient-facing payment method snapshot captured at booking time.';

-- Time-only changes rebuild itemized rows in the existing price snapshot
-- writer. Carry the new deposit snapshot columns through that same preserve
-- mode so reschedules never rewrite the accepted booking terms.
create or replace function public.stamp_appointment_services(
  p_appointment_id uuid,
  p_services text[],
  p_stamp_prices boolean
)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_carried jsonb := '{}'::jsonb;
  v_position int := 0;
  v_item record;
begin
  if coalesce(p_stamp_prices, true) then
    return public.stamp_appointment_services(p_appointment_id, p_services);
  end if;
  v_validation := public.validate_doctor_services(
    (select doctor from public.appointments where id = p_appointment_id), p_services
  );
  if not coalesce((v_validation ->> 'ok')::boolean, false) then return v_validation; end if;
  select coalesce(jsonb_object_agg(i.service, jsonb_build_object(
    'price_egp', i.price_egp,
    'deposit_percentage_snapshot', i.deposit_percentage_snapshot,
    'deposit_amount_egp', i.deposit_amount_egp
  )), '{}'::jsonb)
    into v_carried from public.appointment_services i where i.appointment_id = p_appointment_id;
  delete from public.appointment_services where appointment_id = p_appointment_id;
  for v_item in
    select * from jsonb_to_recordset(v_validation -> 'items')
      as x(service text, position int, duration_minutes int, buffer_minutes int, price_egp numeric)
    order by x.position
  loop
    insert into public.appointment_services (
      appointment_id, service, position, duration_minutes, buffer_minutes,
      price_egp, deposit_percentage_snapshot, deposit_amount_egp
    ) values (
      p_appointment_id, v_item.service, v_position, v_item.duration_minutes,
      v_item.buffer_minutes,
      coalesce((v_carried -> v_item.service ->> 'price_egp')::numeric, v_item.price_egp),
      (v_carried -> v_item.service ->> 'deposit_percentage_snapshot')::numeric,
      coalesce((v_carried -> v_item.service ->> 'deposit_amount_egp')::numeric, 0)
    );
    v_position := v_position + 1;
  end loop;
  update public.appointments a
     set total_price_egp = (select sum(i.price_egp) from public.appointment_services i where i.appointment_id = a.id)
   where a.id = p_appointment_id;
  return v_validation;
end;
$$;
revoke execute on function public.stamp_appointment_services(uuid, text[], boolean) from public, anon, authenticated;

-- Preserve the existing, extensively validated booking implementation as a
-- private transactional core. The public wrapper below applies deposit
-- readiness and quote checks before calling it, then stamps payment state in
-- the same transaction. Public callers cannot reach the bypass core.
alter function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric)
  rename to book_appointment_pre_deposit;
revoke execute on function public.book_appointment_pre_deposit(text, text[], timestamptz, text, text, text, text, numeric)
  from public, anon, authenticated;

alter function public.book_appointment_idempotent(text, text, text[], timestamptz, text, text, text, text, numeric)
  rename to book_appointment_idempotent_pre_deposit;
revoke execute on function public.book_appointment_idempotent_pre_deposit(text, text, text[], timestamptz, text, text, text, text, numeric)
  from public, anon, authenticated;

create or replace function public.booking_price_quote(p_doctor text, p_services text[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_items jsonb;
  v_total_deposit numeric(12,2);
  v_all_deposits_configured boolean;
  v_payment record;
begin
  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;
  if v_validation ->> 'total_price_egp' is null then
    return jsonb_build_object('ok', false, 'code', 'price_not_set', 'items', v_validation -> 'items');
  end if;

  select coalesce(bool_and(s.deposit_percentage is not null), false),
         coalesce(sum(round((i.value ->> 'price_egp')::numeric * s.deposit_percentage / 100, 2)), 0)::numeric(12,2),
         coalesce(jsonb_agg(i.value || jsonb_build_object(
           'deposit_percentage', s.deposit_percentage,
           'deposit_amount_egp', round((i.value ->> 'price_egp')::numeric * s.deposit_percentage / 100, 2)
         ) order by (i.value ->> 'position')::int), '[]'::jsonb)
    into v_all_deposits_configured, v_total_deposit, v_items
    from jsonb_array_elements(v_validation -> 'items') i(value)
    join public.services s on s.slug = i.value ->> 'service';

  select ci.payment_method_name, ci.payment_method_account,
         ci.payment_instructions_ar, ci.payment_instructions_en
    into v_payment from public.clinic_info ci where ci.id = 1;
  return jsonb_build_object(
    'ok', true, 'code', null,
    'items', v_items,
    'total_price_egp', v_validation -> 'total_price_egp',
    'deposit_configured', v_all_deposits_configured,
    'total_deposit_egp', case when v_all_deposits_configured then v_total_deposit else null end,
    'payment_method_configured', v_total_deposit = 0 or (
      nullif(btrim(v_payment.payment_method_name), '') is not null
      and nullif(btrim(v_payment.payment_method_account), '') is not null
      and (nullif(btrim(v_payment.payment_instructions_ar), '') is not null
           or nullif(btrim(v_payment.payment_instructions_en), '') is not null)
    ),
    'payment_method_name', case when v_total_deposit > 0 then v_payment.payment_method_name else null end,
    'payment_method_account', case when v_total_deposit > 0 then v_payment.payment_method_account else null end,
    'payment_instructions_ar', case when v_total_deposit > 0 then v_payment.payment_instructions_ar else null end,
    'payment_instructions_en', case when v_total_deposit > 0 then v_payment.payment_instructions_en else null end
  );
end;
$$;
revoke execute on function public.booking_price_quote(text, text[]) from public;
grant execute on function public.booking_price_quote(text, text[]) to anon, authenticated;

create or replace function public.book_appointment(
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null,
  p_total_price_egp numeric default null,
  p_accepted_deposit_egp numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_quote jsonb;
  v_id uuid;
  v_deposit numeric(12,2);
  v_state text;
  v_all_deposits_configured boolean;
  v_due timestamptz;
  v_payment record;
  v_item record;
  v_result jsonb;
begin
  -- Follow the established global lock order: doctor, service rows, doctor
  -- service rows, then clinic payment settings.
  perform 1 from public.doctors where slug = p_doctor and is_active for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'unavailable'); end if;
  perform public.lock_catalog_pricing_rows(p_doctor, p_services);
  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;
  if v_validation ->> 'total_price_egp' is null then
    return jsonb_build_object('ok', false, 'code', 'price_not_set');
  end if;

  select coalesce(bool_and(s.deposit_percentage is not null), false),
         coalesce(sum(round((i.value ->> 'price_egp')::numeric * s.deposit_percentage / 100, 2)), 0)::numeric(12,2),
         coalesce(jsonb_agg(i.value || jsonb_build_object(
           'deposit_percentage', s.deposit_percentage,
           'deposit_amount_egp', round((i.value ->> 'price_egp')::numeric * s.deposit_percentage / 100, 2)
         ) order by (i.value ->> 'position')::int), '[]'::jsonb)
    into v_all_deposits_configured, v_deposit, v_quote
    from jsonb_array_elements(v_validation -> 'items') i(value)
    join public.services s on s.slug = i.value ->> 'service';
  if not v_all_deposits_configured then
    return jsonb_build_object('ok', false, 'code', 'deposit_not_configured', 'items', v_quote,
      'total_price_egp', (v_validation ->> 'total_price_egp')::numeric,
      'total_deposit_egp', null);
  end if;

  select ci.payment_method_name, ci.payment_method_account,
         ci.payment_instructions_ar, ci.payment_instructions_en
    into v_payment from public.clinic_info ci where ci.id = 1 for share;
  if v_deposit > 0 then
    if nullif(btrim(v_payment.payment_method_name), '') is null
       or nullif(btrim(v_payment.payment_method_account), '') is null
       or (nullif(btrim(v_payment.payment_instructions_ar), '') is null
           and nullif(btrim(v_payment.payment_instructions_en), '') is null) then
      return jsonb_build_object('ok', false, 'code', 'payment_method_not_configured');
    end if;
  end if;

  if (p_total_price_egp is not null
      and p_total_price_egp is distinct from (v_validation ->> 'total_price_egp')::numeric)
     or (v_deposit > 0 and (p_total_price_egp is null or p_accepted_deposit_egp is distinct from v_deposit))
     or (v_deposit = 0 and p_accepted_deposit_egp is not null and p_accepted_deposit_egp is distinct from 0::numeric) then
    return jsonb_build_object('ok', false, 'code', 'price_changed',
      'items', v_quote,
      'total_price_egp', (v_validation ->> 'total_price_egp')::numeric,
      'total_deposit_egp', v_deposit,
      'deposit_configured', true,
      'payment_method_configured', true,
      'payment_method_name', case when v_deposit > 0 then v_payment.payment_method_name else null end,
      'payment_method_account', case when v_deposit > 0 then v_payment.payment_method_account else null end,
      'payment_instructions_ar', case when v_deposit > 0 then v_payment.payment_instructions_ar else null end,
      'payment_instructions_en', case when v_deposit > 0 then v_payment.payment_instructions_en else null end);
  end if;

  -- Re-run the original locked booking seam inside this transaction. Its
  -- checks and appointment/service snapshots remain authoritative.
  v_result := public.book_appointment_pre_deposit(
    p_doctor, p_services, p_start, p_full_name, p_phone, p_email, p_notes, p_total_price_egp
  );
  if not coalesce((v_result ->> 'ok')::boolean, false) then return v_result; end if;
  v_id := (v_result ->> 'id')::uuid;

  if v_deposit > 0 then
    v_due := now() + interval '1 hour';
    v_state := 'awaiting_payment';
  else
    v_due := null;
    v_state := 'not_required';
  end if;

  update public.appointments
     set status = case when v_deposit > 0 then 'pending' else status end,
         deposit_payment_state = v_state,
         deposit_amount_egp = v_deposit,
         deposit_due_at = v_due,
         payment_method_name_snapshot = case when v_deposit > 0 then v_payment.payment_method_name else null end,
         payment_method_account_snapshot = case when v_deposit > 0 then v_payment.payment_method_account else null end,
         payment_instructions_ar_snapshot = case when v_deposit > 0 then v_payment.payment_instructions_ar else null end,
         payment_instructions_en_snapshot = case when v_deposit > 0 then v_payment.payment_instructions_en else null end
   where id = v_id;

  for v_item in select * from jsonb_to_recordset(v_quote)
    as x(service text, deposit_percentage numeric, deposit_amount_egp numeric)
  loop
    update public.appointment_services
       set deposit_percentage_snapshot = v_item.deposit_percentage,
           deposit_amount_egp = v_item.deposit_amount_egp
     where appointment_id = v_id and service = v_item.service;
  end loop;

  return v_result || jsonb_build_object(
    'status', case when v_deposit > 0 then 'pending' else 'confirmed' end,
    'deposit_payment_state', v_state,
    'deposit_amount_egp', v_deposit,
    'deposit_due_at', v_due,
    'items', v_quote,
    'payment_method_name', case when v_deposit > 0 then v_payment.payment_method_name else null end,
    'payment_method_account', case when v_deposit > 0 then v_payment.payment_method_account else null end,
    'payment_instructions_ar', case when v_deposit > 0 then v_payment.payment_instructions_ar else null end,
    'payment_instructions_en', case when v_deposit > 0 then v_payment.payment_instructions_en else null end
    , 'payment_method_configured', true
  );
end;
$$;
revoke execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric, numeric) from public;
grant execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric, numeric) to anon, authenticated;

-- Existing single-service callers route through the guarded array overload.
create or replace function public.book_appointment(
  p_doctor text, p_service text, p_start timestamptz, p_full_name text,
  p_phone text, p_email text default null, p_notes text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  return public.book_appointment(p_doctor,
    case when p_service is null then array[]::text[] else array[p_service] end,
    p_start, p_full_name, p_phone, p_email, p_notes, null::numeric, null::numeric);
end;
$$;
revoke execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) to anon, authenticated;

create or replace function public.book_appointment_idempotent(
  p_idempotency_key text,
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null,
  p_total_price_egp numeric default null,
  p_accepted_deposit_egp numeric default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_key text;
  v_key_hash text;
  v_payload_hash text;
  v_claim record;
  v_result jsonb;
begin
  delete from public.appointment_booking_idempotency where created_at < now() - interval '7 days';
  v_key := btrim(coalesce(p_idempotency_key, ''));
  if v_key = '' then return jsonb_build_object('ok', false, 'code', 'missing_idempotency_key'); end if;
  if length(v_key) > 200 then return jsonb_build_object('ok', false, 'code', 'invalid_idempotency_key'); end if;
  v_key_hash := encode(extensions.digest('patient-booking/v1' || chr(10) || v_key, 'sha256'), 'hex');
  v_payload_hash := encode(extensions.digest((select jsonb_build_object(
    'doctor', p_doctor, 'services', to_jsonb(p_services),
    'start', to_char(p_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'full_name', p_full_name, 'phone', p_phone, 'email', p_email, 'notes', p_notes,
    'total_price_egp', p_total_price_egp, 'accepted_deposit_egp', p_accepted_deposit_egp
  ))::text, 'sha256'), 'hex');
  insert into public.appointment_booking_idempotency(key_hash, payload_hash)
    values (v_key_hash, v_payload_hash) on conflict (key_hash) do nothing;
  select payload_hash, response into v_claim from public.appointment_booking_idempotency
   where key_hash = v_key_hash for update;
  if not found or v_claim.payload_hash is distinct from v_payload_hash then
    return jsonb_build_object('ok', false, 'code', 'idempotency_key_reuse');
  end if;
  if v_claim.response is not null then return v_claim.response || jsonb_build_object('replayed', true); end if;
  v_result := public.book_appointment(p_doctor, p_services, p_start, p_full_name, p_phone,
    p_email, p_notes, p_total_price_egp, p_accepted_deposit_egp);
  if coalesce((v_result ->> 'ok')::boolean, false) then
    update public.appointment_booking_idempotency set response = v_result,
      appointment_id = (v_result ->> 'id')::uuid where key_hash = v_key_hash;
    return v_result || jsonb_build_object('replayed', false);
  end if;
  delete from public.appointment_booking_idempotency where key_hash = v_key_hash;
  return v_result;
end;
$$;
revoke execute on function public.book_appointment_idempotent(text, text, text[], timestamptz, text, text, text, text, numeric, numeric) from public;
grant execute on function public.book_appointment_idempotent(text, text, text[], timestamptz, text, text, text, text, numeric, numeric) to anon, authenticated;

-- Keep the secure token behavior and 3-hour rule unchanged for ordinary
-- confirmed appointments; deposit-pending bookings can cancel until payment
-- is approved, regardless of the visit cutoff.
alter function public.self_service_cancel(text, text) rename to self_service_cancel_pre_deposit;
revoke execute on function public.self_service_cancel_pre_deposit(text, text) from public, anon, authenticated;
create or replace function public.self_service_cancel(p_token text, p_session_token text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text;
  v_id uuid;
  v_status text;
  v_payment_state text;
  v_starts_at timestamptz;
begin
  delete from public.appointment_sessions where expires_at < now();
  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');
  if p_session_token is not null then
    select a.id, a.status, a.deposit_payment_state, a.starts_at
      into v_id, v_status, v_payment_state, v_starts_at
      from public.appointments a join public.appointment_sessions ss on ss.appointment_id = a.id
     where ss.token_hash = v_hash and ss.expires_at > now() for update of a;
  else
    select a.id, a.status, a.deposit_payment_state, a.starts_at
      into v_id, v_status, v_payment_state, v_starts_at
      from public.appointments a join public.appointment_access_tokens t on t.appointment_id = a.id
     where t.token_hash = v_hash for update of a;
  end if;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_status = 'pending' and v_payment_state = 'awaiting_payment' then
    null;
  elsif v_status in ('confirmed', 'reschedule_required') then
    if v_starts_at is null or v_starts_at <= now() + interval '3 hours' then
      return jsonb_build_object('ok', false, 'code', 'cutoff');
    end if;
  else
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  if p_session_token is not null then perform set_config('app.change_authorization_hash', v_hash, true); end if;
  update public.appointments set status = 'cancelled',
    deposit_payment_state = case when deposit_payment_state = 'awaiting_payment' then 'cancelled' else deposit_payment_state end
   where id = v_id and ((status = 'pending' and deposit_payment_state = 'awaiting_payment')
     or status in ('confirmed', 'reschedule_required'));
  if not found then return jsonb_build_object('ok', false, 'code', 'unavailable'); end if;
  delete from public.appointment_access_tokens where appointment_id = v_id;
  delete from public.appointment_sessions where appointment_id = v_id;
  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_cancel(text, text) from public;
grant execute on function public.self_service_cancel(text, text) to anon, authenticated;

alter function public.self_service_get(text, text) rename to self_service_get_pre_deposit;
revoke execute on function public.self_service_get_pre_deposit(text, text) from public, anon, authenticated;
create or replace function public.self_service_get(p_token text, p_session_token text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_appointment jsonb;
  v_data record;
  v_id uuid;
begin
  v_result := public.self_service_get_pre_deposit(p_token, p_session_token);
  if not coalesce((v_result ->> 'ok')::boolean, false) then return v_result; end if;
  v_appointment := v_result -> 'appointment';
  v_id := (v_appointment ->> 'id')::uuid;
  select a.deposit_payment_state, a.deposit_amount_egp, a.deposit_due_at,
         a.payment_method_name_snapshot, a.payment_method_account_snapshot,
         a.payment_instructions_ar_snapshot, a.payment_instructions_en_snapshot
    into v_data from public.appointments a where a.id = v_id;
  v_appointment := v_appointment || jsonb_build_object(
    'deposit_payment_state', v_data.deposit_payment_state,
    'deposit_amount_egp', v_data.deposit_amount_egp,
    'deposit_due_at', v_data.deposit_due_at,
    'payment_method_name', v_data.payment_method_name_snapshot,
    'payment_method_account', v_data.payment_method_account_snapshot,
    'payment_instructions_ar', v_data.payment_instructions_ar_snapshot,
    'payment_instructions_en', v_data.payment_instructions_en_snapshot,
    'cancellable', case when v_data.deposit_payment_state = 'awaiting_payment'
      then (v_appointment ->> 'status') = 'pending'
      else coalesce((v_appointment ->> 'cancellable')::boolean, false) end
  );
  return jsonb_set(v_result, '{appointment}', v_appointment);
end;
$$;
revoke execute on function public.self_service_get(text, text) from public;
grant execute on function public.self_service_get(text, text) to anon, authenticated;
