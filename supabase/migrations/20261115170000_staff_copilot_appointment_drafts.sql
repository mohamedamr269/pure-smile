-- Issue #183: appointment drafts created by the staff copilot are committed
-- only by the in-panel staff confirmation action. Price acceptance and
-- idempotency are rechecked in this transaction before the existing atomic
-- staff_create_appointment business seam is called.

create table if not exists public.staff_copilot_appointment_idempotency (
  key_hash text primary key check (key_hash ~ '^[0-9a-f]{64}$'),
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  appointment_id uuid references public.appointments(id) on delete cascade,
  response jsonb check (response is null or jsonb_typeof(response) = 'object'),
  created_at timestamptz not null default now()
);

create index if not exists staff_copilot_appointment_idempotency_created_idx
  on public.staff_copilot_appointment_idempotency(created_at);

alter table public.staff_copilot_appointment_idempotency enable row level security;
revoke all on table public.staff_copilot_appointment_idempotency from public, anon, authenticated;

create or replace function public.staff_create_appointment_with_quote(
  p_idempotency_key text,
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_patient_record_id uuid,
  p_expected_total_price_egp numeric,
  p_quote_confirmed boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_key_hash text;
  v_payload_hash text;
  v_claim record;
  v_patient record;
  v_doctor_slug text := btrim(coalesce(p_doctor, ''));
  v_services text[];
  v_start timestamptz := p_start;
  v_validation jsonb;
  v_normalized_phone text;
  v_quote jsonb;
  v_result jsonb;
begin
  if v_actor is null or not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if not p_quote_confirmed then
    return jsonb_build_object('ok', false, 'code', 'price_confirmation_required');
  end if;
  if v_key = '' or length(v_key) < 16 or length(v_key) > 200
     or v_key !~ '^[A-Za-z0-9._~-]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_idempotency_key');
  end if;
  if p_expected_total_price_egp is not null and p_expected_total_price_egp < 0 then
    return jsonb_build_object('ok', false, 'code', 'invalid_price_quote');
  end if;

  -- Keep only a short replay window. No raw key or patient contact value is
  -- stored; the table is unreadable outside this RPC.
  delete from public.staff_copilot_appointment_idempotency
   where created_at < now() - interval '7 days';

  v_key_hash := encode(extensions.digest(
    'staff-copilot-appointment/v1' || chr(10) || v_actor::text || chr(10) || v_key,
    'sha256'
  ), 'hex');
  v_payload_hash := encode(extensions.digest((select jsonb_build_object(
    'actor', v_actor,
    'doctor', v_doctor_slug,
    'services', to_jsonb(coalesce(p_services, '{}')),
    'start', case when v_start is null then null else to_char(v_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') end,
    'patient_record_id', p_patient_record_id,
    'expected_total_price_egp', p_expected_total_price_egp,
    'quote_confirmed', p_quote_confirmed
  ))::text, 'sha256'), 'hex');

  insert into public.staff_copilot_appointment_idempotency(key_hash, payload_hash)
  values (v_key_hash, v_payload_hash)
  on conflict (key_hash) do nothing;

  select payload_hash, response
    into v_claim
    from public.staff_copilot_appointment_idempotency
   where key_hash = v_key_hash
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'idempotency_key_reuse');
  end if;
  if v_claim.payload_hash is distinct from v_payload_hash then
    return jsonb_build_object('ok', false, 'code', 'idempotency_key_reuse');
  end if;
  if v_claim.response is not null then
    return v_claim.response || jsonb_build_object('replayed', true);
  end if;

  -- Preserve staff_create_appointment's lock ordering: patient identity,
  -- normalized-phone advisory lock, doctor row, then pricing catalog rows.
  select full_name, phone, email
    into v_patient
    from public.patient_records
   where id = p_patient_record_id
   for update;
  if not found then
    delete from public.staff_copilot_appointment_idempotency where key_hash = v_key_hash;
    return jsonb_build_object('ok', false, 'code', 'patient_not_found');
  end if;
  -- Normalize the request without reading catalog rows before acquiring the
  -- doctor and pricing locks in the established global order.
  select coalesce(array_agg(service order by first_position), '{}')
    into v_services
    from (
      select btrim(value) as service, min(ordinality) as first_position
        from unnest(coalesce(p_services, '{}')) with ordinality as requested(value, ordinality)
       where value is not null and btrim(value) <> ''
       group by btrim(value)
    ) normalized;
  if coalesce(array_length(v_services, 1), 0) = 0 then
    delete from public.staff_copilot_appointment_idempotency where key_hash = v_key_hash;
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  v_normalized_phone := public.normalize_phone(v_patient.phone);
  perform pg_advisory_xact_lock(hashtext(v_normalized_phone)::bigint);

  perform 1 from public.doctors where slug = v_doctor_slug and is_active for update;
  if not found then
    delete from public.staff_copilot_appointment_idempotency where key_hash = v_key_hash;
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  perform public.lock_catalog_pricing_rows(v_doctor_slug, v_services);

  v_validation := public.validate_doctor_services(v_doctor_slug, v_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    delete from public.staff_copilot_appointment_idempotency where key_hash = v_key_hash;
    return jsonb_build_object('ok', false, 'code', coalesce(v_validation ->> 'code', 'unavailable'));
  end if;
  v_quote := jsonb_build_object(
    'ok', true,
    'code', null,
    'items', v_validation -> 'items',
    'total_price_egp', v_validation -> 'total_price_egp'
  );
  if not coalesce((v_quote ->> 'ok')::boolean, false) then
    delete from public.staff_copilot_appointment_idempotency where key_hash = v_key_hash;
    return jsonb_build_object('ok', false, 'code', coalesce(v_quote ->> 'code', 'unavailable'));
  end if;
  if (v_quote -> 'total_price_egp') is distinct from to_jsonb(p_expected_total_price_egp) then
    delete from public.staff_copilot_appointment_idempotency where key_hash = v_key_hash;
    return jsonb_build_object('ok', false, 'code', 'price_changed', 'quote', v_quote);
  end if;

  v_result := public.staff_create_appointment(
    v_doctor_slug, v_services, v_start, p_patient_record_id,
    v_patient.full_name, v_patient.phone, v_patient.email
  );
  if coalesce((v_result ->> 'ok')::boolean, false) then
    v_result := v_result || jsonb_build_object(
      'total_price_egp', v_quote -> 'total_price_egp',
      'replayed', false
    );
    update public.staff_copilot_appointment_idempotency
       set response = v_result,
           appointment_id = (v_result ->> 'id')::uuid
     where key_hash = v_key_hash;
    return v_result;
  end if;

  -- Failed attempts do not reserve a key. A fresh draft gets its own key,
  -- and a retry can recheck a slot that later becomes available.
  delete from public.staff_copilot_appointment_idempotency where key_hash = v_key_hash;
  return v_result;
end;
$$;

revoke execute on function public.staff_create_appointment_with_quote(text, text, text[], timestamptz, uuid, numeric, boolean)
  from public, anon;
grant execute on function public.staff_create_appointment_with_quote(text, text, text[], timestamptz, uuid, numeric, boolean)
  to authenticated;

comment on table public.staff_copilot_appointment_idempotency is
  'Seven-day, hash-keyed idempotency claims for staff copilot appointment creation. Stores only the request hash and safe booking result; no raw keys or contact values.';
comment on function public.staff_create_appointment_with_quote(text, text, text[], timestamptz, uuid, numeric, boolean) is
  'Staff-only appointment creation for a reviewed copilot draft. Atomically revalidates the accepted catalog quote, delegates reservation to staff_create_appointment, and replays successful identical requests.';
