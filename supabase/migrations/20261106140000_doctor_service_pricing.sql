-- Doctor-specific service pricing in patient booking (issue #85).
--
-- Model (all amounts are EGP, numeric(12,2), non-negative):
--   * `services.price_egp`        — administrator-configured BASE price.
--   * `doctor_services.price_egp` — optional per-doctor OVERRIDE; NULL
--     inherits the base. NULL is never zero: unset ≠ free.
--   * The effective price of a doctor/service pair is EXACTLY
--     `coalesce(doctor_services.price_egp, services.price_egp)` — always
--     computed server-side so no browser can drift from the database.
--   * Self-service booking refuses any selection with an unset effective
--     price (`price_not_set`) and atomically revalidates the quote the
--     patient accepted: a changed amount NEVER books silently — it answers
--     `price_changed` (with the fresh server quote) and the patient must
--     reconfirm.
--   * A confirmed appointment stores IMMUTABLE snapshots: `price_egp` per
--     `appointment_services` row and `total_price_egp` on `appointments`.
--     Later catalog edits never touch committed snapshots; staff doctor/time
--     changes preserve them too.
--
-- Reuses the SAME booking seam (issues #2/#27/#47/#65): one validator, one
-- itemization writer, one overlap discipline, one idempotency wrapper. No
-- second booking path exists. Staff walk-in creation keeps its own rules
-- (no quote required) but stamps snapshots the same way.

-- ---------------------------------------------------------------------------
-- Catalog price configuration
-- ---------------------------------------------------------------------------
alter table public.services
  add column if not exists price_egp numeric(12, 2)
  check (price_egp is null or price_egp >= 0);

alter table public.doctor_services
  add column if not exists price_egp numeric(12, 2)
  check (price_egp is null or price_egp >= 0);

comment on column public.services.price_egp is
  'Base EGP price (issue #85). NULL = unset (never bookable self-service); 0 = free. NULL is distinguishable from free.';

comment on column public.doctor_services.price_egp is
  'Optional per-doctor EGP price override (issue #85). NULL inherits services.price_egp.';

-- ---------------------------------------------------------------------------
-- Immutable booking-time price snapshots (issue #85)
-- ---------------------------------------------------------------------------
alter table public.appointment_services
  add column if not exists price_egp numeric(12, 2)
  check (price_egp is null or price_egp >= 0);

alter table public.appointments
  add column if not exists total_price_egp numeric(12, 2)
  check (total_price_egp is null or total_price_egp >= 0);

comment on column public.appointment_services.price_egp is
  'Immutable snapshot of the effective EGP price at booking time (issue #85). NULL only on legacy rows.';

comment on column public.appointments.total_price_egp is
  'Immutable snapshot of the confirmed visit total in EGP (issue #85). NULL only on legacy rows.';

-- ---------------------------------------------------------------------------
-- Summary of the replaced/re-added database functions
-- ---------------------------------------------------------------------------
--   validate_doctor_services(text, text[])        — items gain effective
--     price_egp; total_price_egp is NULL exactly when any item is unpriced.
--   stamp_appointment_services(uuid, text[])      — writes per-service price
--     snapshots with current effective prices + the appointment total.
--   stamp_appointment_services(uuid, text[], boolean) — preserve variant for
--     time-only changes: carries committed snapshot values forward verbatim.
--   booking_price_quote(text, text[])             — public per-service quote.
--   book_appointment(text, text[], ..., numeric)  — the SAME visit seam with
--     the accepted quote (issue #85); the defaulted parameter ALSO answers
--     legacy 7-argument calls (no separate overload: two array forms would
--     make 7-argument resolution ambiguous), and the single-service
--     overload delegates with no accepted quote (validate-only).
--   book_appointment_idempotent(text, ..., numeric) — quote joins the payload
--     hash so a different accepted total can never replay the same key.
--   lock_catalog_pricing_rows(text, text[])       — INTERNAL: row-locks the
--     effective-price catalog rows (services + doctor_services for the
--     selection, slug-ordered) BEFORE any price is read, so a concurrent
--     admin price write can never commit between quote revalidation and the
--     committed visit. Lock order everywhere (deadlock-free): doctor rows →
--     services rows (slug asc) → doctor_services rows (slug asc).
--   self_service_get / staff_appointment_roster    — snapshots surfaced.
--   staff_update_appointment / staff_reschedule    — snapshot preservation.
--   staff_create_appointment                      — fresh snapshots, locked
--     like public booking.
--   admin_* pricing (base + overrides)             — issue #85 management.

-- ---------------------------------------------------------------------------
-- Reusable server-side business validation (issues #47 + #85)
-- ---------------------------------------------------------------------------
create or replace function public.validate_doctor_services(
  p_doctor text,
  p_services text[]
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_list text[];
  v_slug text;
  v_duration int;
  v_buffer int;
  v_price numeric(12, 2);
  v_total_duration int := 0;
  v_total_buffer int := 0;
  v_total_price numeric(12, 2) := 0;
  v_all_priced boolean := true;
  v_items jsonb := '[]'::jsonb;
  v_position int := 0;
begin
  -- Normalize: trim, drop nulls/empties, collapse duplicates. An empty
  -- selection is invalid (a visit without a service cannot exist).
  select array_agg(x order by first_position)
    into v_list
    from (
      select x, min(position) as first_position
        from unnest(coalesce(p_services, '{}')) with ordinality as input_service(x, position)
       where x is not null and btrim(x) <> ''
       group by x
    ) ordered_services;
  v_list := coalesce(v_list, '{}'::text[]);

  if coalesce(array_length(v_list, 1), 0) = 0
     or coalesce(array_length(p_services, 1), 0) != array_length(v_list, 1) then
    return jsonb_build_object(
      'ok', false,
      'code', case
        when coalesce(array_length(p_services, 1), 0) > 0
             and array_length(v_list, 1) != array_length(p_services, 1)
          then 'duplicate_service'
        else 'unavailable'
      end
    );
  end if;

  -- Every selected service must be active with an EXPLICIT duration and
  -- buffer (issue #2: never assume either). First miss decides the code.
  foreach v_slug in array v_list loop
    select duration_minutes, buffer_minutes
      into v_duration, v_buffer
      from public.services
     where slug = v_slug and is_active;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'unavailable');
    end if;
    if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
      return jsonb_build_object('ok', false, 'code', 'no_duration');
    end if;
  end loop;

  -- Every selected service must be offered by the doctor.
  if exists (
    select 1
      from unnest(v_list) as s(slug)
     where not exists (
       select 1 from public.doctor_services ds
        where ds.doctor_slug = p_doctor and ds.service_slug = s.slug
     )
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_offered');
  end if;

  -- Itemized totals: the reserved interval is Σ durations + Σ buffers and
  -- the visit total is Σ effective prices (override, else base). NULL
  -- total ⇔ at least one selected service has an unset effective price.
  foreach v_slug in array v_list loop
    select s.duration_minutes, s.buffer_minutes, coalesce(ds.price_egp, s.price_egp)
      into v_duration, v_buffer, v_price
      from public.services s
      left join public.doctor_services ds
        on ds.doctor_slug = p_doctor and ds.service_slug = s.slug
     where s.slug = v_slug and s.is_active;
    v_total_duration := v_total_duration + v_duration;
    v_total_buffer := v_total_buffer + v_buffer;
    if v_price is null then
      v_all_priced := false;
    else
      v_total_price := v_total_price + v_price;
    end if;
    v_items := v_items || jsonb_build_object(
      'service', v_slug,
      'position', v_position,
      'duration_minutes', v_duration,
      'buffer_minutes', v_buffer,
      'price_egp', v_price
    );
    v_position := v_position + 1;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'services', v_list,
    'items', v_items,
    'total_duration', v_total_duration,
    'total_buffer', v_total_buffer,
    'total_price_egp', case when v_all_priced then v_total_price else null end
  );
end;
$$;
revoke execute on function public.validate_doctor_services(text, text[]) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Itemization writer variants (issues #47 + #85).
--
-- Both re-place the itemized rows inside the caller's transaction and keep
-- `appointments.total_price_egp` consistent with the stamped rows.
--
--   (uuid, text[])             — fresh stamps: current effective prices.
--                                Used by every CREATE path (patient + staff).
--   (uuid, text[], boolean)    — p_stamp_prices = false: PRESERVE mode. The
--                                appointment's committed per-service price
--                                values are carried forward verbatim (a
--                                service never itemized before stays null),
--                                so doctor/time-only changes never rewrite
--                                committed snapshots.
-- ---------------------------------------------------------------------------
create or replace function public.stamp_appointment_services(
  p_appointment_id uuid,
  p_services text[]
)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_position int := 0;
  v_item record;
begin
  v_validation := public.validate_doctor_services(
    (select doctor from public.appointments where id = p_appointment_id),
    p_services
  );
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return v_validation;
  end if;

  delete from public.appointment_services where appointment_id = p_appointment_id;
  for v_item in
    select * from jsonb_to_recordset(v_validation -> 'items')
      as x(service text, position int, duration_minutes int, buffer_minutes int, price_egp numeric)
    order by x.position
  loop
    insert into public.appointment_services
      (appointment_id, service, position, duration_minutes, buffer_minutes, price_egp)
    values
      (p_appointment_id, v_item.service, v_position, v_item.duration_minutes,
       v_item.buffer_minutes, v_item.price_egp);
    v_position := v_position + 1;
  end loop;

  -- The total snapshot is always the sum of the itemized prices; NULL
  -- exactly when any selected service carried no price.
  update public.appointments a
     set total_price_egp = (select sum(i.price_egp)
                              from public.appointment_services i
                             where i.appointment_id = a.id)
   where a.id = p_appointment_id;

  return v_validation;
end;
$$;
revoke execute on function public.stamp_appointment_services(uuid, text[]) from public, anon, authenticated;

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
    (select doctor from public.appointments where id = p_appointment_id),
    p_services
  );
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return v_validation;
  end if;

  -- Committed snapshots survive time-only changes untouched.
  select coalesce(jsonb_object_agg(i.service, to_jsonb(i.price_egp)), '{}'::jsonb)
    into v_carried
    from public.appointment_services i
   where i.appointment_id = p_appointment_id;

  delete from public.appointment_services where appointment_id = p_appointment_id;
  for v_item in
    select * from jsonb_to_recordset(v_validation -> 'items')
      as x(service text, position int, duration_minutes int, buffer_minutes int, price_egp numeric)
    order by x.position
  loop
    insert into public.appointment_services
      (appointment_id, service, position, duration_minutes, buffer_minutes, price_egp)
    values
      (p_appointment_id, v_item.service, v_position, v_item.duration_minutes,
       v_item.buffer_minutes, coalesce((v_carried ->> v_item.service)::numeric, v_item.price_egp));
    v_position := v_position + 1;
  end loop;

  update public.appointments a
     set total_price_egp = (select sum(i.price_egp)
                              from public.appointment_services i
                             where i.appointment_id = a.id)
   where a.id = p_appointment_id;

  return v_validation;
end;
$$;
revoke execute on function public.stamp_appointment_services(uuid, text[], boolean)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Public server-side quote (issue #85): the exact per-service amounts and
-- total a patient is shown, computed from the selected doctor's effective
-- prices. The booking RPC revalidates this quote atomically.
-- ---------------------------------------------------------------------------
create or replace function public.booking_price_quote(
  p_doctor text,
  p_services text[]
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
begin
  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'items', v_validation -> 'items',
    'total_price_egp', v_validation -> 'total_price_egp'
  );
end;
$$;
revoke execute on function public.booking_price_quote(text, text[]) from public;
grant execute on function public.booking_price_quote(text, text[]) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Catalog pricing locks (issue #85): the atomic quote-revalidation seam.
--
-- Under READ COMMITTED, the doctor-row lock does NOT serialize a patient
-- booking against admin catalog price writes: `book_appointment` reads
-- effective prices inside `validate_doctor_services` with plain MVCC reads
-- and commits LATER, while `admin_update_service` and
-- `admin_update_doctor_service` lock only the single catalog row they write.
-- Without a shared serialization point an admin price edit can commit AFTER
-- the booking passed quote revalidation but BEFORE the booking commits —
-- confirming a price the patient never accepted.
--
-- Every transaction that reads or fresh-stamps these prices therefore pins
-- the exact rows whose `price_egp` it uses, in ONE fixed global order
-- (no deadlocks):
--   1. doctor row(s)            (FOR UPDATE)
--   2. services rows, slug asc  (FOR UPDATE)
--   3. doctor_services rows, slug asc (FOR UPDATE)
-- The admin writers touch only their one catalog row — always a subset of
-- this schedule — so either the booking waits for the admin edit to commit
-- (and then re-reads the NEW committed price: `price_changed`) or the admin
-- edit waits for the booking to commit, leaving the immutable snapshots
-- untouched. Both interleavings are coherent; never both at once.
-- ---------------------------------------------------------------------------

create or replace function public.lock_catalog_pricing_rows(
  p_doctor text,
  p_services text[]
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  -- Same normalization as validate_doctor_services: trim, drop nulls and
  -- empties (duplicates are harmless — re-locking a row is a no-op). The
  -- explicit ORDER BY keeps the schedule deterministic even when concurrent
  -- transactions share only part of their selection.
  perform 1
    from public.services s
   where s.slug in (
           select btrim(x)
             from unnest(coalesce(p_services, '{}')) as x
            where x is not null and btrim(x) <> ''
         )
   order by s.slug
   for update;

  perform 1
    from public.doctor_services ds
   where ds.doctor_slug = p_doctor
     and ds.service_slug in (
           select btrim(x)
             from unnest(coalesce(p_services, '{}')) as x
            where x is not null and btrim(x) <> ''
         )
   order by ds.service_slug
   for update;
end;
$$;
revoke execute on function public.lock_catalog_pricing_rows(text, text[])
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Online booking: array form, NOW carrying the accepted quote (issue #85).
--   * Any selected service with an unset effective price is refused online
--     (`price_not_set`) — unset is not free.
--   * When a quote total is supplied, the server ARITHMETICALLY revalidates
--     it under the same doctor-row lock as the rest of the reservation; a
--     mismatch refuses with `price_changed` and never books.
--   * Without a quote (legacy 7-arg callers) the unset-price rule still
--     applies; only the mismatch check is skipped.
-- The legacy 7-arg array overload delegates with no accepted quote, as does
-- the single-service overload unchanged.
-- ---------------------------------------------------------------------------
create or replace function public.book_appointment(
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null,
  p_total_price_egp numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_total_duration int;
  v_ends_at timestamptz;
  v_appointment_id uuid;
  v_booking_reference text;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
  v_primary_service text;
  v_server_total numeric(12, 2);

  v_norm_phone text;
  v_norm_email text;
  v_matching_count int;
  v_target_patient_id uuid := null;
  v_single_patient record;
  v_cand record;
  v_repeat_conflict boolean := false;
begin
  if length(btrim(coalesce(p_full_name, ''))) < 2 then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;
  if length(btrim(coalesce(p_phone, ''))) < 6 then
    return jsonb_build_object('ok', false, 'code', 'invalid_phone');
  end if;
  if p_email is not null and btrim(p_email) != '' and p_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  -- Issue #27: serialize same-contact online attempts on the normalized
  -- phone BEFORE any read.
  v_norm_phone := public.normalize_phone(p_phone);
  if v_norm_phone <> '' then
    perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);
  end if;

  -- Lock doctor row to serialize reservations for this doctor.
  perform 1 from public.doctors where slug = p_doctor and is_active for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Issue #85: pin the effective-price catalog rows BEFORE reading them, so
  -- a concurrent admin price write cannot commit between the quote
  -- revalidation below and the atomic snapshot stamp (see the catalog
  -- pricing locks comment above for the lock schedule).
  perform public.lock_catalog_pricing_rows(p_doctor, p_services);

  -- Reusable multi-service validation (active services, explicit durations
  -- AND buffers, all offered by the doctor) — now with effective prices.
  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;
  v_total_duration := (v_validation ->> 'total_duration')::int
                    + (v_validation ->> 'total_buffer')::int;

  -- Issue #85: an unset effective price is not free — self-service booking
  -- is refused until the clinic configures pricing.
  if (v_validation ->> 'total_price_egp') is null then
    return jsonb_build_object('ok', false, 'code', 'price_not_set');
  end if;
  v_server_total := (v_validation ->> 'total_price_egp')::numeric(12, 2);

  -- Atomic quote revalidation: a changed amount never books silently. The
  -- refusal carries the fresh server quote so the patient can reconfirm.
  if p_total_price_egp is not null
     and p_total_price_egp is distinct from v_server_total then
    return jsonb_build_object(
      'ok', false,
      'code', 'price_changed',
      'items', v_validation -> 'items',
      'total_price_egp', v_server_total
    );
  end if;

  if not exists (
    select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_published');
  end if;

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

  -- ONE contiguous interval for the whole visit: Σ durations + Σ buffers.
  v_ends_at := p_start + (v_total_duration * interval '1 minute');

  v_dow := extract(dow from v_local_date)::int;
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = p_doctor and exception_date = v_local_date
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed');
  elsif v_exception_kind = 'hours' then
    select exists (
      select 1 from public.schedule_exceptions
       where doctor_slug = p_doctor
         and exception_date = v_local_date
         and kind = 'hours'
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = p_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  end if;

  if not v_within_hours then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  if exists (
    select 1 from public.appointments
     where doctor = p_doctor
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  -- Keep new records, candidate reviews, itemized services, and the
  -- appointment in one subtransaction so a last-moment scheduling conflict
  -- leaves no orphaned patient data behind.
  begin
    -- Reusable patient record resolution (issue #15/#48): re-checked inside
    -- the phone-serialized transaction.
    select count(*) into v_matching_count
      from public.patient_records
     where public.normalize_phone(phone) = v_norm_phone;

    if v_matching_count = 0 then
      -- No match: create a new patient record.
      insert into public.patient_records (full_name, phone, email)
      values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
      returning id into v_target_patient_id;
    elsif v_matching_count = 1 then
      select id, full_name into v_single_patient
        from public.patient_records
       where public.normalize_phone(phone) = v_norm_phone
       limit 1;

      if lower(btrim(v_single_patient.full_name)) = lower(btrim(p_full_name)) then
        -- Clear same-person match: reuse the existing record.
        v_target_patient_id := v_single_patient.id;
      else
        -- Shared phone, differing identity: separate record plus candidate
        -- review for reception — never auto-merged.
        insert into public.patient_records (full_name, phone, email)
        values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
        returning id into v_target_patient_id;

        insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
        values (v_target_patient_id, v_single_patient.id, 'pending')
        on conflict do nothing;
      end if;
    else
      -- Ambiguous shared phone: separate record plus candidate reviews.
      insert into public.patient_records (full_name, phone, email)
      values (btrim(p_full_name), btrim(p_phone), nullif(btrim(p_email), ''))
      returning id into v_target_patient_id;

      for v_cand in
        select id from public.patient_records
         where public.normalize_phone(phone) = v_norm_phone
           and id != v_target_patient_id
      loop
        insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
        values (v_target_patient_id, v_cand.id, 'pending')
        on conflict do nothing;
      end loop;
    end if;

    -- Issue #27: repeat-identity check for online bookings without a
    -- staff-selected record (normalized phone AND equal e-mail; a shared
    -- phone alone never blocks distinct people).
    v_norm_email := lower(nullif(btrim(p_email), ''));
    if v_norm_email is not null then
      perform 1
        from public.appointments a
       where a.status in ('confirmed', 'pending')
         and a.starts_at is not null
         and a.ends_at is not null
         and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
         and public.normalize_phone(a.phone) = v_norm_phone
         and lower(coalesce(a.email, '')) = v_norm_email
         and (a.patient_record_id is null or a.patient_record_id <> v_target_patient_id)
       order by a.id
       for update;
      if found then
        v_repeat_conflict := true;
      end if;
    end if;

    if not v_repeat_conflict then
      -- Primary service = first selected service (legacy single-service
      -- column stays meaningful for older readers).
      v_primary_service := v_validation -> 'items' -> 0 ->> 'service';

      insert into public.appointments (
        full_name, phone, email, service, doctor, appointment_date, appointment_time,
        notes, status, starts_at, duration_minutes, buffer_minutes, patient_record_id
      ) values (
        btrim(p_full_name),
        btrim(p_phone),
        nullif(btrim(p_email), ''),
        v_primary_service,
        p_doctor,
        v_local_date,
        to_char(v_local_cairo, 'HH12:MI AM'),
        nullif(btrim(p_notes), ''),
        'confirmed',
        p_start,
        (v_validation ->> 'total_duration')::int,
        (v_validation ->> 'total_buffer')::int,
        v_target_patient_id
      )
      returning id, booking_reference into v_appointment_id, v_booking_reference;

      -- Itemize the selection INSIDE the same atomic write: per-service
      -- price snapshots + the appointment total (issue #85).
      v_validation := public.stamp_appointment_services(
        v_appointment_id,
        array(select jsonb_array_elements_text(v_validation -> 'services'))
      );
    end if;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  if v_repeat_conflict then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'id', v_appointment_id,
    'booking_reference', v_booking_reference,
    'total_price_egp', v_server_total
  );
end;
$$;
revoke execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric) from public;
grant execute on function public.book_appointment(text, text[], timestamptz, text, text, text, text, numeric) to anon, authenticated;

-- Legacy array callers need no separate 7-arg overload: an explicit 7-arg
-- overload would make 7-argument calls AMBIGUOUS against the 8-arg form
-- (Postgres picks by signature, and the defaulted trailing parameter keeps
-- both candidates alive). The 8-arg creation above accepts 7-argument calls
-- through its default, and its `null` default means "no accepted quote" —
-- exactly the legacy semantics. Flip overloading on its head: the 7-arg
-- delegator is REMOVED, the resolution stays single-candidate for every
-- arg count.
drop function if exists public.book_appointment(
  text, text[], timestamptz, text, text, text, text
);

-- Legacy single-service overload: delegates into the array form with NO
-- accepted quote (unset-price rule still applies; shape otherwise unchanged).
create or replace function public.book_appointment(
  p_doctor text,
  p_service text,
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.book_appointment(
    p_doctor,
    case when p_service is null then array[]::text[] else array[p_service] end,
    p_start, p_full_name, p_phone, p_email, p_notes,
    null::numeric
  );
end;
$$;
revoke execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Idempotent patient booking (issue #65 + #85): the accepted quote total
-- joins the canonicalized payload, so re-using a key with a different
-- accepted total can never replay a committed booking.
--
-- The pre-#85 8-arg primary is DROPPED, not kept as a delegator: an 8-arg
-- sibling would make 8-argument calls ambiguous against this 9-arg form
-- (defaulted trailing parameter), and a stale payload hash without the
-- accepted total would let a changed quote replay a committed booking —
-- exactly what issue #85 forbids. Legacy 8-argument callers resolve here
-- through the `null` default (= validate-only, no accepted total).
-- ---------------------------------------------------------------------------
drop function if exists public.book_appointment_idempotent(
  text, text, text[], timestamptz, text, text, text, text
);
create or replace function public.book_appointment_idempotent(
  p_idempotency_key text,
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_notes text default null,
  p_total_price_egp numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key text;
  v_key_hash text;
  v_payload_hash text;
  v_claim record;
  v_result jsonb;
begin
  -- Bounded storage: expire claims older than 7 days on any call.
  delete from public.appointment_booking_idempotency
   where created_at < now() - interval '7 days';

  v_key := btrim(coalesce(p_idempotency_key, ''));
  if v_key = '' then
    return jsonb_build_object('ok', false, 'code', 'missing_idempotency_key');
  end if;
  if length(v_key) > 200 then
    return jsonb_build_object('ok', false, 'code', 'invalid_idempotency_key');
  end if;

  v_key_hash := encode(
    extensions.digest('patient-booking/v1' || chr(10) || v_key, 'sha256'),
    'hex'
  );
  v_payload_hash := encode(
    extensions.digest(
      (select jsonb_build_object(
        'doctor', p_doctor,
        'services', to_jsonb(p_services),
        'start', to_char(p_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'full_name', p_full_name,
        'phone', p_phone,
        'email', p_email,
        'notes', p_notes,
        'total_price_egp', p_total_price_egp
      ))::text,
      'sha256'
    ),
    'hex'
  );

  insert into public.appointment_booking_idempotency
    (key_hash, payload_hash)
  values (v_key_hash, v_payload_hash)
  on conflict (key_hash) do nothing;

  select payload_hash, response
    into v_claim
    from public.appointment_booking_idempotency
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

  v_result := public.book_appointment(
    p_doctor, p_services, p_start, p_full_name, p_phone, p_email, p_notes,
    p_total_price_egp
  );

  if coalesce((v_result ->> 'ok')::boolean, false) then
    update public.appointment_booking_idempotency
       set response = v_result,
           appointment_id = (v_result ->> 'id')::uuid
     where key_hash = v_key_hash;
    return v_result || jsonb_build_object('replayed', false);
  end if;

  delete from public.appointment_booking_idempotency
   where key_hash = v_key_hash;
  return v_result;
end;
$$;
revoke execute on function public.book_appointment_idempotent(text, text, text[], timestamptz, text, text, text, text, numeric) from public, anon;
grant execute on function public.book_appointment_idempotent(text, text, text[], timestamptz, text, text, text, text, numeric)
  to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Staff update (issue #47 + #85): time/doctor-only changes PRESERVE the
-- committed price snapshots; a changed service selection stamps a fresh
-- snapshot for the new visit.
-- (Body identical to the #47 definition; only the stamp calls changed.)
-- ---------------------------------------------------------------------------
create or replace function public.staff_update_appointment(
  p_id uuid,
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_full_name text,
  p_phone text,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.appointments%rowtype;
  v_validation jsonb;
  v_schedule_changed boolean;
  v_services_changed boolean;
  v_current_services text[] := array[]::text[];
  v_effective_services text[] := array[]::text[];
  v_duration int;
  v_buffer int;
  v_end timestamptz;
  v_local timestamp;
  v_full_name text := btrim(coalesce(p_full_name, ''));
  v_phone text := btrim(coalesce(p_phone, ''));
  v_email text := nullif(btrim(p_email), '');
begin
  if not public.is_staff() then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
  if length(v_full_name) < 2 then return jsonb_build_object('ok', false, 'code', 'invalid_name'); end if;
  if length(v_phone) < 6 then return jsonb_build_object('ok', false, 'code', 'invalid_phone'); end if;
  if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  select * into v_old from public.appointments where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_old.status <> 'confirmed' then return jsonb_build_object('ok', false, 'code', 'invalid_status'); end if;

  -- Current itemized selection (empty for un-itemized legacy rows).
  select coalesce(array_agg(i.service order by i.position, i.service), array[]::text[])
    into v_current_services
    from public.appointment_services i
   where i.appointment_id = p_id;

  v_services_changed := coalesce(array_length(p_services, 1), 0) > 0
    and v_current_services is distinct from p_services;

  -- Services the appointment currently carries (itemized selection, or the
  -- legacy single-service column for older rows).
  if coalesce(array_length(v_current_services, 1), 0) > 0 then
    v_effective_services := v_current_services;
  else
    v_effective_services := case
      when v_old.service is null then array[]::text[]
      else array[v_old.service]
    end;
  end if;

  v_schedule_changed := v_old.doctor is distinct from p_doctor
                     or v_services_changed
                     or v_old.starts_at is distinct from p_start;

  if v_schedule_changed then
    perform 1 from public.doctors
     where slug in (v_old.doctor, p_doctor) and is_active
     order by slug for update;
    v_validation := public.staff_validate_appointment_slot(
      p_doctor,
      case
        when v_services_changed then p_services
        else v_effective_services
      end,
      p_start,
      p_id
    );
    if not coalesce((v_validation ->> 'ok')::boolean, false) then
      return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
    end if;
    v_duration := (v_validation ->> 'duration_minutes')::int;
    v_buffer := (v_validation ->> 'buffer_minutes')::int;
    v_end := (v_validation ->> 'ends_at')::timestamptz;
    v_local := p_start at time zone 'Africa/Cairo';
  else
    -- Contact-detail-only edit: never touch the anchored reservation.
    v_duration := v_old.duration_minutes;
    v_buffer := v_old.buffer_minutes;
    v_end := v_old.ends_at;
    v_local := v_old.starts_at at time zone 'Africa/Cairo';
  end if;

  if v_old.patient_record_id is not null then
    update public.patient_records
       set full_name = v_full_name, phone = v_phone, email = v_email, updated_at = now()
     where id = v_old.patient_record_id;
  end if;

  update public.appointments
     set full_name = v_full_name,
         phone = v_phone,
         email = v_email,
         doctor = case when v_schedule_changed then p_doctor else v_old.doctor end,
         service = case when v_services_changed then p_services[1] else v_old.service end,
         starts_at = case when v_schedule_changed then p_start else v_old.starts_at end,
         ends_at = case when v_schedule_changed then v_end else v_old.ends_at end,
         appointment_date = case when v_schedule_changed then v_local::date else v_old.appointment_date end,
         appointment_time = case when v_schedule_changed then to_char(v_local, 'HH12:MI AM') else v_old.appointment_time end,
         duration_minutes = case when v_schedule_changed then v_duration else v_old.duration_minutes end,
         buffer_minutes = case when v_schedule_changed then v_buffer else v_old.buffer_minutes end
   where id = p_id;

  if v_services_changed then
    -- A changed selection is a NEW visit: fresh price snapshots under the
    -- (possibly new) doctor. Fresh prices are locked first in the catalog
    -- lock schedule (issue #85) so the new snapshots are atomic against
    -- concurrent admin price writes.
    perform public.lock_catalog_pricing_rows(p_doctor, p_services);
    v_validation := public.stamp_appointment_services(p_id, p_services);
  elsif v_schedule_changed then
    -- Doctor/time-only change: refresh the itemized schedule copies while
    -- PRESERVING the committed price snapshots verbatim (issue #85).
    v_validation := public.stamp_appointment_services(p_id, v_effective_services, false);
  end if;
  return jsonb_build_object('ok', true, 'code', null);
exception when exclusion_violation then
  return jsonb_build_object('ok', false, 'code', 'conflict');
end;
$$;
revoke execute on function public.staff_update_appointment(uuid, text, text[], timestamptz, text, text, text) from public, anon;
grant execute on function public.staff_update_appointment(uuid, text, text[], timestamptz, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Staff reschedule (issue #85): time-only change — price snapshots are
-- carried forward verbatim.
-- (Body identical to the staff appointment API definition; one stamp call.)
-- ---------------------------------------------------------------------------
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

  if v_appointment.status not in ('confirmed', 'pending', 'cancelled') then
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
           status = 'confirmed'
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

-- ---------------------------------------------------------------------------
-- Staff walk-in creation (issue #85): re-emission of the require-explicit-
-- patient-reuse definition with ONE addition — the fresh price snapshots
-- stamped at the end are locked in the catalog lock schedule first, exactly
-- like patient booking, so a concurrent admin price write cannot interleave
-- between the stamp's price read and the committed walk-in visit.
-- ---------------------------------------------------------------------------
create or replace function public.staff_create_appointment(
  p_doctor text,
  p_services text[],
  p_start timestamptz,
  p_patient_record_id uuid default null,
  p_full_name text default null,
  p_phone text default null,
  p_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_validation jsonb;
  v_full_name text;
  v_phone text;
  v_email text;
  v_patient_id uuid := p_patient_record_id;
  v_local timestamp;
  v_id uuid;
  v_reference text;
  v_norm_phone text;
  v_match_count int;
  v_match record;
  v_candidate record;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_patient_record_id is not null then
    select full_name, phone, email into v_full_name, v_phone, v_email
      from public.patient_records where id = p_patient_record_id;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'patient_not_found');
    end if;
  else
    v_full_name := btrim(coalesce(p_full_name, ''));
    v_phone := btrim(coalesce(p_phone, ''));
    v_email := nullif(btrim(p_email), '');
    if length(v_full_name) < 2 then return jsonb_build_object('ok', false, 'code', 'invalid_name'); end if;
    if length(v_phone) < 6 then return jsonb_build_object('ok', false, 'code', 'invalid_phone'); end if;
    if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
      return jsonb_build_object('ok', false, 'code', 'invalid_email');
    end if;
  end if;

  -- Keep the same lock ordering as public booking. This makes the identity
  -- recheck authoritative even when another receptionist books concurrently.
  v_norm_phone := public.normalize_phone(v_phone);
  perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);

  perform 1 from public.doctors where slug = p_doctor and is_active for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'unavailable'); end if;

  -- Issue #85: fresh price snapshots are stamped below; pin the effective-
  -- price catalog rows first (same schedule as public booking) so concurrent
  -- admin price edits cannot commit between the stamp's read and the write.
  perform public.lock_catalog_pricing_rows(p_doctor, p_services);

  v_validation := public.staff_validate_appointment_slot(p_doctor, p_services, p_start);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;

  v_local := p_start at time zone 'Africa/Cairo';
  begin
    if v_patient_id is null then
      select count(*) into v_match_count
        from public.patient_records
       where public.normalize_phone(phone) = v_norm_phone;

      if v_match_count = 0 then
        insert into public.patient_records (full_name, phone, email)
        values (v_full_name, v_phone, v_email)
        returning id into v_patient_id;
      elsif v_match_count = 1 then
        select id, full_name into v_match
          from public.patient_records
         where public.normalize_phone(phone) = v_norm_phone
         limit 1;

        if lower(btrim(v_match.full_name)) = lower(btrim(v_full_name)) then
          -- Do not silently reuse a record when staff chose the new-patient
          -- path; require the existing record to be explicitly selected.
          return jsonb_build_object('ok', false, 'code', 'patient_selection_required');
        end if;

        insert into public.patient_records (full_name, phone, email)
        values (v_full_name, v_phone, v_email)
        returning id into v_patient_id;
        insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
        values (v_patient_id, v_match.id, 'pending')
        on conflict do nothing;
      else
        insert into public.patient_records (full_name, phone, email)
        values (v_full_name, v_phone, v_email)
        returning id into v_patient_id;
        for v_candidate in
          select id from public.patient_records
           where public.normalize_phone(phone) = v_norm_phone
             and id != v_patient_id
        loop
          insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
          values (v_patient_id, v_candidate.id, 'pending')
          on conflict do nothing;
        end loop;
      end if;
    end if;

    insert into public.appointments (
      full_name, phone, email, service, doctor, appointment_date, appointment_time,
      notes, status, starts_at, duration_minutes, buffer_minutes, patient_record_id
    ) values (
      v_full_name, v_phone, v_email,
      v_validation -> 'services' ->> 0,
      p_doctor, v_local::date, to_char(v_local, 'HH12:MI AM'),
      null, 'confirmed', p_start,
      (v_validation ->> 'duration_minutes')::int,
      (v_validation ->> 'buffer_minutes')::int,
      v_patient_id
    ) returning id, booking_reference into v_id, v_reference;

    v_validation := public.stamp_appointment_services(
      v_id,
      array(select jsonb_array_elements_text(v_validation -> 'services'))
    );
  exception when exclusion_violation then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'id', v_id,
    'booking_reference', v_reference
  );
end;
$$;

revoke execute on function public.staff_create_appointment(text, text[], timestamptz, uuid, text, text, text) from public, anon;
grant execute on function public.staff_create_appointment(text, text[], timestamptz, uuid, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Readability (issue #85): the itemized projections surface the committed
-- price snapshots, falling back to the legacy single-service column so
-- pre-#47 appointments remain fully readable.
-- ---------------------------------------------------------------------------
create or replace function public.self_service_get(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_row record;
begin
  v_hash := encode(extensions.digest(btrim(coalesce(p_token, '')), 'sha256'), 'hex');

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
    join public.appointment_access_tokens t on t.appointment_id = a.id
    left join public.doctors d on d.slug = a.doctor
    left join public.services s on s.slug = a.service
   where t.token_hash = v_hash;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'appointment', null);
  end if;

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
      'editable', (v_row.status = 'confirmed' and v_row.starts_at is not null and v_row.starts_at > now()),
      'cancellable', (v_row.status = 'confirmed' and v_row.starts_at is not null and v_row.starts_at > now() + interval '3 hours')
    )
  );
end;
$$;
revoke execute on function public.self_service_get(text) from public;
grant execute on function public.self_service_get(text) to anon, authenticated;

-- Staff roster rows carry the itemized prices (legacy fallback preserved;
-- the existing single-service keys are unchanged for older readers).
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
     and v_status not in ('pending', 'confirmed', 'cancelled', 'completed') then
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

revoke execute on function public.staff_appointment_roster(date, date, text, text, text, text, integer, integer, boolean)
  from public, anon;
grant execute on function public.staff_appointment_roster(date, date, text, text, text, text, integer, integer, boolean)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Administrator pricing (issue #85). Same doctrine as issue #69: SECURITY
-- DEFINER RPCs re-verify is_clinic_administrator() themselves, mutations are
-- field-allowlisted and append-only audited, and the base/override pair is
-- the ONLY truth for effective prices (the interface merely displays it).
--
-- Base price: services.create/update accept `price_egp` (explicit null =
-- unset = not bookable self-service; 0 = free).
-- Overrides: doctor-services pairs accept an optional price; a dedicated
-- update sets or clears it without touching eligibility.
-- ---------------------------------------------------------------------------

-- Clinic_admin_audit gains the doctor-service price action.
do $$
declare
  r record;
begin
  for r in
    select conname from pg_constraint
     where conrelid = 'public.clinic_admin_audit'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%action%'
  loop
    execute format('alter table public.clinic_admin_audit drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.clinic_admin_audit
  add constraint clinic_admin_audit_action_check
  check (action in (
    'doctor.create', 'doctor.update',
    'service.create', 'service.update',
    'doctor_service.create', 'doctor_service.update', 'doctor_service.delete',
    'weekly_hours.create', 'weekly_hours.delete',
    'schedule_exception.set', 'schedule_exception.delete'
  ));

-- EGP price extraction shared by the service patch validator and the
-- doctor-service override writers: explicit null = unset, otherwise a
-- non-negative decimal with at most two fractional digits (≤ 10,000,000).
create or replace function public.admin_extract_price_egp(p_value jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_text text;
  v_price numeric(12, 2);
begin
  if p_value = 'null'::jsonb then
    return jsonb_build_object('ok', true, 'code', null, 'price_egp', null::numeric);
  end if;
  if jsonb_typeof(p_value) is distinct from 'number' then
    return jsonb_build_object('ok', false, 'code', 'invalid_price');
  end if;
  v_text := p_value #>> '{}';
  -- Literal decimal digits only (exponent spellings are refused).
  if v_text is null or v_text !~ '^[0-9]+(\.[0-9]{1,2})?$'
     or length(split_part(v_text, '.', 1)) > 8 then
    return jsonb_build_object('ok', false, 'code', 'invalid_price');
  end if;
  v_price := v_text::numeric(12, 2);
  if v_price is null or v_price < 0 or v_price > 10000000 then
    return jsonb_build_object('ok', false, 'code', 'invalid_price');
  end if;
  return jsonb_build_object('ok', true, 'code', null, 'price_egp', v_price);
end;
$$;
revoke execute on function public.admin_extract_price_egp(jsonb)
  from public, anon, authenticated;

-- Allowlisted service projection gains the configured base price.
create or replace function public.admin_service_row(p_slug text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'slug', s.slug,
    'name_ar', s.name_ar,
    'name_en', s.name_en,
    'description_ar', s.description_ar,
    'description_en', s.description_en,
    'duration_minutes', s.duration_minutes,
    'buffer_minutes', s.buffer_minutes,
    'price_egp', s.price_egp,
    'pain_level', s.pain_level,
    'icon', s.icon,
    'image_url', s.image_url,
    'is_active', s.is_active
  )
    from public.services s
   where s.slug = p_slug;
$$;
revoke execute on function public.admin_service_row(text) from public, anon, authenticated;

-- Service validators/create/update: price_egp joins the allowlist; duration
-- and buffer re-validate on every write exactly as before (unchanged bounds).
create or replace function public.admin_validate_service_patch(
  p_patch jsonb,
  p_allow_slug boolean
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := case when p_allow_slug then array[
      'slug', 'name_ar', 'name_en', 'description_ar', 'description_en',
      'duration_minutes', 'buffer_minutes', 'price_egp', 'pain_level',
      'icon', 'image_url', 'is_active']
    else array[
      'name_ar', 'name_en', 'description_ar', 'description_en',
      'duration_minutes', 'buffer_minutes', 'price_egp', 'pain_level',
      'icon', 'image_url', 'is_active']
  end;
  v_required text[] := case when p_allow_slug then array[
      'slug', 'name_ar', 'name_en']
    else array[]::text[]
  end;
  v_unknown text;
  v_key text;
  v_value jsonb;
  v_text text;
  v_verdict jsonb;
  v_norm jsonb := '{}'::jsonb;
begin
  if p_patch is null or jsonb_typeof(p_patch) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_body');
  end if;

  select k into v_unknown
    from jsonb_object_keys(p_patch) k
   where k <> all(v_allowed)
   limit 1;
  if v_unknown is not null then
    return jsonb_build_object('ok', false, 'code', 'unknown_field');
  end if;

  if p_allow_slug then
    if not coalesce(p_patch ? 'slug', false) then
      return jsonb_build_object('ok', false, 'code', 'invalid_slug');
    end if;
    v_text := btrim(p_patch ->> 'slug');
    if v_text is null or length(v_text) not between 1 and 120
       or v_text !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
      return jsonb_build_object('ok', false, 'code', 'invalid_slug');
    end if;
    v_norm := jsonb_set(v_norm, array['slug'], to_jsonb(v_text));
  end if;

  foreach v_key in array v_required loop
    if not coalesce(p_patch ? v_key, false) then
      return jsonb_build_object('ok', false, 'code', 'invalid_' || v_key);
    end if;
  end loop;

  foreach v_key in array array['name_ar', 'name_en'] loop
    if p_patch ? v_key then
      v_text := btrim(p_patch ->> v_key);
      if v_text is null or length(v_text) not between 1 and 200 then
        return jsonb_build_object('ok', false, 'code', 'invalid_' || v_key);
      end if;
      v_norm := jsonb_set(v_norm, array[v_key], to_jsonb(v_text));
    end if;
  end loop;

  foreach v_key in array array['description_ar', 'description_en'] loop
    if p_patch ? v_key then
      v_text := btrim(p_patch ->> v_key);
      if v_text is null or length(v_text) > 2000 then
        return jsonb_build_object('ok', false, 'code', 'invalid_' || v_key);
      end if;
      v_norm := jsonb_set(v_norm, array[v_key], to_jsonb(coalesce(v_text, '')));
    end if;
  end loop;

  -- duration_minutes: whole number 1..1440, or explicit null (unbookable).
  if p_patch ? 'duration_minutes' then
    v_value := p_patch -> 'duration_minutes';
    if v_value = 'null'::jsonb then
      v_norm := jsonb_set(v_norm, array['duration_minutes'], 'null'::jsonb);
    else
      v_text := case when jsonb_typeof(v_value) = 'number' then v_value #>> '{}' end;
      if v_text is null or v_text !~ '^-?[0-9]+$'
         or v_text::int not between 1 and 1440 then
        return jsonb_build_object('ok', false, 'code', 'invalid_duration');
      end if;
      v_norm := jsonb_set(v_norm, array['duration_minutes'], to_jsonb(v_text::int));
    end if;
  end if;

  -- buffer_minutes: whole number 0..1440, or explicit null (unbookable).
  if p_patch ? 'buffer_minutes' then
    v_value := p_patch -> 'buffer_minutes';
    if v_value = 'null'::jsonb then
      v_norm := jsonb_set(v_norm, array['buffer_minutes'], 'null'::jsonb);
    else
      v_text := case when jsonb_typeof(v_value) = 'number' then v_value #>> '{}' end;
      if v_text is null or v_text !~ '^-?[0-9]+$'
         or v_text::int not between 0 and 1440 then
        return jsonb_build_object('ok', false, 'code', 'invalid_buffer');
      end if;
      v_norm := jsonb_set(v_norm, array['buffer_minutes'], to_jsonb(v_text::int));
    end if;
  end if;

  -- price_egp: non-negative decimal (≤ 2 decimals), or explicit null = unset.
  if p_patch ? 'price_egp' then
    v_verdict := public.admin_extract_price_egp(p_patch -> 'price_egp');
    if not coalesce((v_verdict ->> 'ok')::boolean, false) then
      return jsonb_build_object('ok', false, 'code', 'invalid_price');
    end if;
    v_norm := jsonb_set(v_norm, array['price_egp'], to_jsonb(v_verdict -> 'price_egp'));
  end if;

  if p_patch ? 'pain_level' then
    v_value := p_patch -> 'pain_level';
    if v_value = 'null'::jsonb then
      v_norm := jsonb_set(v_norm, array['pain_level'], 'null'::jsonb);
    else
      v_text := btrim(coalesce(p_patch ->> 'pain_level', ''));
      if v_text not in ('painless', 'mild', 'moderate') then
        return jsonb_build_object('ok', false, 'code', 'invalid_pain_level');
      end if;
      v_norm := jsonb_set(v_norm, array['pain_level'], to_jsonb(v_text));
    end if;
  end if;

  if p_patch ? 'icon' then
    v_value := p_patch -> 'icon';
    if v_value = 'null'::jsonb then
      v_norm := jsonb_set(v_norm, array['icon'], 'null'::jsonb);
    else
      if jsonb_typeof(v_value) is distinct from 'string' then
        return jsonb_build_object('ok', false, 'code', 'invalid_icon');
      end if;
      v_text := btrim(v_value #>> '{}');
      if v_text is null or length(v_text) not between 1 and 200 then
        return jsonb_build_object('ok', false, 'code', 'invalid_icon');
      end if;
      v_norm := jsonb_set(v_norm, array['icon'], to_jsonb(v_text));
    end if;
  end if;

  if p_patch ? 'image_url' then
    v_value := p_patch -> 'image_url';
    if v_value = 'null'::jsonb then
      v_norm := jsonb_set(v_norm, array['image_url'], 'null'::jsonb);
    else
      if jsonb_typeof(v_value) is distinct from 'string' then
        return jsonb_build_object('ok', false, 'code', 'invalid_image_url');
      end if;
      v_text := btrim(v_value #>> '{}');
      if v_text is null or v_text !~ '^https?://' or length(v_text) > 500 then
        return jsonb_build_object('ok', false, 'code', 'invalid_image_url');
      end if;
      v_norm := jsonb_set(v_norm, array['image_url'], to_jsonb(v_text));
    end if;
  end if;

  if p_patch ? 'is_active' then
    if jsonb_typeof(p_patch -> 'is_active') is distinct from 'boolean' then
      return jsonb_build_object('ok', false, 'code', 'invalid_is_active');
    end if;
    v_norm := jsonb_set(v_norm, array['is_active'], p_patch -> 'is_active');
  end if;

  return jsonb_build_object('ok', true, 'code', null, 'patch', v_norm);
end;
$$;

revoke execute on function public.admin_validate_service_patch(jsonb, boolean)
  from public, anon, authenticated;

create or replace function public.admin_create_service(p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array[
    'slug', 'name_ar', 'name_en', 'description_ar', 'description_en',
    'duration_minutes', 'buffer_minutes', 'price_egp', 'pain_level',
    'icon', 'image_url', 'is_active'];
  v_verdict jsonb;
  v_norm jsonb;
  v_after jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_patch is null or jsonb_typeof(p_patch) is distinct from 'object'
     or not exists (select 1 from jsonb_object_keys(p_patch)) then
    return jsonb_build_object('ok', false, 'code', 'empty_update');
  end if;

  v_verdict := public.admin_validate_service_patch(p_patch, true);
  if not coalesce((v_verdict ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_verdict ->> 'code');
  end if;
  v_norm := v_verdict -> 'patch';

  begin
    insert into public.services (slug, name_ar, name_en, description_ar,
        description_en, duration_minutes, buffer_minutes, price_egp,
        pain_level, icon, image_url, is_active)
      values (
        v_norm ->> 'slug',
        coalesce(v_norm ->> 'name_ar', ''),
        coalesce(v_norm ->> 'name_en', ''),
        coalesce(v_norm ->> 'description_ar', ''),
        coalesce(v_norm ->> 'description_en', ''),
        (v_norm ->> 'duration_minutes')::int,
        (v_norm ->> 'buffer_minutes')::int,
        (v_norm ->> 'price_egp')::numeric,
        v_norm ->> 'pain_level',
        v_norm ->> 'icon',
        v_norm ->> 'image_url',
        coalesce((v_norm ->> 'is_active')::boolean, true));
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'duplicate');
  end;

  v_after := public.admin_service_row(v_norm ->> 'slug');
  perform public.admin_record_changes(
    'service.create', 'service', v_norm ->> 'slug',
    public.admin_field_changes(null::jsonb, v_after, v_allowed));

  return jsonb_build_object('ok', true, 'code', null, 'service', v_after,
    'changes', public.admin_field_changes(null::jsonb, v_after, v_allowed));
end;
$$;

revoke execute on function public.admin_create_service(jsonb) from public, anon;
grant execute on function public.admin_create_service(jsonb) to authenticated;

create or replace function public.admin_update_service(
  p_service text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array[
    'name_ar', 'name_en', 'description_ar', 'description_en',
    'duration_minutes', 'buffer_minutes', 'price_egp', 'pain_level',
    'icon', 'image_url', 'is_active'];
  v_verdict jsonb;
  v_norm jsonb;
  v_before jsonb;
  v_after jsonb;
  v_changes jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_service is null or btrim(p_service) = ''
     or p_service !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;

  if p_patch is null or jsonb_typeof(p_patch) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_body');
  end if;
  if not exists (select 1 from jsonb_object_keys(p_patch)) then
    return jsonb_build_object('ok', false, 'code', 'empty_update');
  end if;

  v_verdict := public.admin_validate_service_patch(p_patch, false);
  if not coalesce((v_verdict ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_verdict ->> 'code');
  end if;
  v_norm := v_verdict -> 'patch';

  select public.admin_service_row(p_service) into v_before
    from public.services s
   where s.slug = p_service
   for update;
  if v_before is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  v_after := v_before || v_norm;
  v_changes := public.admin_field_changes(v_before, v_after, v_allowed);

  if jsonb_array_length(v_changes) > 0 then
    begin
      update public.services
         set name_ar = v_after ->> 'name_ar',
             name_en = v_after ->> 'name_en',
             description_ar = coalesce(v_after ->> 'description_ar', ''),
             description_en = coalesce(v_after ->> 'description_en', ''),
             duration_minutes = (v_after ->> 'duration_minutes')::int,
             buffer_minutes = (v_after ->> 'buffer_minutes')::int,
             price_egp = (v_after ->> 'price_egp')::numeric,
             pain_level = v_after ->> 'pain_level',
             icon = v_after ->> 'icon',
             image_url = v_after ->> 'image_url',
             is_active = (v_after ->> 'is_active')::boolean
       where slug = p_service;
    exception when check_violation then
      return jsonb_build_object('ok', false, 'code', 'invalid_update');
    end;

    perform public.admin_record_changes(
      'service.update', 'service', p_service, v_changes);
  end if;

  return jsonb_build_object('ok', true, 'code', null,
    'service', public.admin_service_row(p_service), 'changes', v_changes);
end;
$$;

revoke execute on function public.admin_update_service(text, jsonb) from public, anon;
grant execute on function public.admin_update_service(text, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Doctor-service eligibility with the per-doctor price override.
-- Listing rows expose the base, the override, and the effective price with
-- its source so the interface can clearly show inherited vs overridden.
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_doctor_services(p_doctor text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;

  if not exists (select 1 from public.doctors where slug = p_doctor) then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  return jsonb_build_object('ok', true, 'code', null, 'doctor', p_doctor,
    'eligibility',
    (select coalesce(jsonb_agg(jsonb_build_object(
          'service_slug', ds.service_slug,
          'service_name_ar', s2.name_ar,
          'service_name_en', s2.name_en,
          'service_is_active', s2.is_active,
          'service_price_egp', s2.price_egp,
          'override_price_egp', ds.price_egp,
          'price_egp', coalesce(ds.price_egp, s2.price_egp),
          'price_source', case
            when ds.price_egp is not null then 'override'
            when s2.price_egp is not null then 'inherited'
            else 'unset'
          end
        ) order by ds.service_slug), '[]'::jsonb)
       from public.doctor_services ds
       join public.services s2 on s2.slug = ds.service_slug
      where ds.doctor_slug = p_doctor));
end;
$$;

revoke execute on function public.admin_list_doctor_services(text) from public, anon;
grant execute on function public.admin_list_doctor_services(text) to authenticated;

-- The admin-handler-visible eligibility row shape (single source of truth).
create or replace function public.admin_doctor_service_row(
  p_doctor text,
  p_service text
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'service_slug', ds.service_slug,
    'service_name_ar', s.name_ar,
    'service_name_en', s.name_en,
    'service_is_active', s.is_active,
    'service_price_egp', s.price_egp,
    'override_price_egp', ds.price_egp,
    'price_egp', coalesce(ds.price_egp, s.price_egp),
    'price_source', case
      when ds.price_egp is not null then 'override'
      when s.price_egp is not null then 'inherited'
      else 'unset'
    end
  )
    from public.doctor_services ds
    join public.services s on s.slug = ds.service_slug
   where ds.doctor_slug = p_doctor
     and ds.service_slug = p_service;
$$;
revoke execute on function public.admin_doctor_service_row(text, text)
  from public, anon, authenticated;

-- Add one eligibility pair. Both rows must exist; a duplicate pair is 409.
-- The 3-arg overload accepts an optional EGP override price at creation.
create or replace function public.admin_add_doctor_service(
  p_doctor text,
  p_service text,
  p_price_egp numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_added boolean := false;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
     or p_service is null or btrim(p_service) = ''
     or p_service !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;
  if p_price_egp is not null and p_price_egp < 0 then
    return jsonb_build_object('ok', false, 'code', 'invalid_price');
  end if;

  perform 1 from public.doctors where slug = p_doctor for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  perform 1 from public.services where slug = p_service for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  begin
    insert into public.doctor_services (doctor_slug, service_slug, price_egp)
      values (p_doctor, p_service, p_price_egp)
      on conflict do nothing;
    v_added := found;
  end;

  if v_added then
    perform public.admin_record_changes(
      'doctor_service.create', 'doctor_service', p_doctor || '/' || p_service,
      jsonb_build_array(
        jsonb_build_object('field', 'service_slug', 'before', null, 'after', p_service),
        jsonb_build_object('field', 'price_egp', 'before', null, 'after', p_price_egp)));
    return jsonb_build_object('ok', true, 'code', null,
      'doctor', p_doctor, 'service', p_service,
      'row', public.admin_doctor_service_row(p_doctor, p_service));
  end if;

  return jsonb_build_object('ok', false, 'code', 'duplicate');
end;
$$;

revoke execute on function public.admin_add_doctor_service(text, text) from public, anon;
revoke execute on function public.admin_add_doctor_service(text, text, numeric) from public, anon;
grant execute on function public.admin_add_doctor_service(text, text) to authenticated;
grant execute on function public.admin_add_doctor_service(text, text, numeric) to authenticated;

-- Keep the 2-arg overload anchored to the same behavior (null price).
create or replace function public.admin_delete_doctor_service(
  p_doctor text,
  p_service text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_service text;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
     or p_service is null or btrim(p_service) = ''
     or p_service !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;

  delete from public.doctor_services ds
   where ds.doctor_slug = p_doctor and ds.service_slug = p_service
   returning ds.service_slug into v_service;

  if v_service is null then
    return jsonb_build_object('ok', true, 'code', null,
      'doctor', p_doctor, 'service', p_service, 'deleted', false);
  end if;

  perform public.admin_record_changes(
    'doctor_service.delete', 'doctor_service', p_doctor || '/' || p_service,
    jsonb_build_array(
      jsonb_build_object('field', 'service_slug', 'before', p_service, 'after', null)));
  return jsonb_build_object('ok', true, 'code', null,
    'doctor', p_doctor, 'service', p_service, 'deleted', true);
end;
$$;

revoke execute on function public.admin_delete_doctor_service(text, text)
  from public, anon;
grant execute on function public.admin_delete_doctor_service(text, text)
  to authenticated;

-- Set or clear one doctor/service price override WITHOUT touching
-- eligibility. Explicit null clears the override (the pair inherits again);
-- the before/after trail records the override value.
create or replace function public.admin_update_doctor_service(
  p_doctor text,
  p_service text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array['price_egp'];
  v_unknown text;
  v_value jsonb;
  v_verdict jsonb;
  v_price numeric(12, 2);
  v_before jsonb;
  v_changes jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
     or p_service is null or btrim(p_service) = ''
     or p_service !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;

  if p_patch is null or jsonb_typeof(p_patch) is distinct from 'object'
     or not exists (select 1 from jsonb_object_keys(p_patch)) then
    return jsonb_build_object('ok', false, 'code', 'invalid_body');
  end if;

  select k into v_unknown
    from jsonb_object_keys(p_patch) k
   where k <> all(v_allowed)
   limit 1;
  if v_unknown is not null then
    return jsonb_build_object('ok', false, 'code', 'unknown_field');
  end if;

  if not coalesce(p_patch ? 'price_egp', false) then
    return jsonb_build_object('ok', false, 'code', 'invalid_price');
  end if;
  v_value := p_patch -> 'price_egp';
  v_verdict := public.admin_extract_price_egp(v_value);
  if not coalesce((v_verdict ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', 'invalid_price');
  end if;
  v_price := (v_verdict ->> 'price_egp')::numeric(12, 2);

  perform 1
    from public.doctor_services ds
   where ds.doctor_slug = p_doctor and ds.service_slug = p_service
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  v_before := public.admin_doctor_service_row(p_doctor, p_service);
  if (v_before -> 'override_price_egp') is not distinct from to_jsonb(v_price) then
    -- Nothing moved: no audit row, mirrors the idempotent doctor-service
    -- create doctrine.
    return jsonb_build_object('ok', true, 'code', null, 'doctor', p_doctor,
      'service', p_service, 'row', v_before, 'changes', '[]'::jsonb);
  end if;

  update public.doctor_services ds
     set price_egp = v_price
   where ds.doctor_slug = p_doctor and ds.service_slug = p_service;

  v_changes := public.admin_field_changes(
    v_before, public.admin_doctor_service_row(p_doctor, p_service),
    array['override_price_egp', 'price_egp', 'price_source']);
  perform public.admin_record_changes(
    'doctor_service.update', 'doctor_service', p_doctor || '/' || p_service,
    v_changes);

  return jsonb_build_object('ok', true, 'code', null, 'doctor', p_doctor,
    'service', p_service,
    'row', public.admin_doctor_service_row(p_doctor, p_service),
    'changes', v_changes);
end;
$$;

revoke execute on function public.admin_update_doctor_service(text, text, jsonb)
  from public, anon;
grant execute on function public.admin_update_doctor_service(text, text, jsonb)
  to authenticated;
