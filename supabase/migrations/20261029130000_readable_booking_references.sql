-- Readable booking references for appointments (issue #26).
--
--   * `booking_reference` — eight uppercase characters from an alphabet
--     without visually ambiguous characters (no O/0, I/1/L). Random,
--     unguessable (31^8 ≈ 8.5e11 combinations), never sequential; allocated
--     server-side for EVERY insert path via a BEFORE INSERT trigger, with
--     DB-level uniqueness (unique index + format CHECK).
--   * Appointment UUIDs and all relationships are unchanged. The existing
--     UUID booking ID stays valid for public self-service lookup, and the
--     readable reference is an additional bearer reference of the same trust
--     class: self-service RPCs by reference return the same minimal fields
--     they already return by UUID (no phone, no notes, nothing more).
--   * The reference is immutable in behavior: reschedule/cancel/status
--     changes never touch the column, so it stays stable for the
--     appointment's lifetime.
--   * Existing rows are backfilled once so every appointment (including
--     legacy ones already shared with patients by UUID) gains a readable
--     reference for staff and patients alike.

create or replace function public.generate_booking_reference(p_attempts integer default 25)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- Read-aloud alphabet: digits 2-9 and letters minus I, L, O, 0, 1.
  v_alphabet text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_reference text;
  v_bytes bytea;
  v_i int;
  v_j int;
  v_attempt int := 0;
begin
  loop
    v_attempt := v_attempt + 1;
    if v_attempt > greatest(coalesce(p_attempts, 25), 1) then
      raise exception 'unable to allocate a unique booking reference after % attempts', v_attempt - 1;
    end if;
    v_bytes := extensions.gen_random_bytes(8);
    v_reference := '';
    for v_i in 1..8 loop
      v_j := (get_byte(v_bytes, v_i - 1) % length(v_alphabet)) + 1;
      v_reference := v_reference || substr(v_alphabet, v_j, 1);
    end loop;
    -- Serialize a same-reference collision so the second generator sees the
    -- committed reference and retries before the unique index is checked.
    perform pg_advisory_xact_lock(pg_catalog.hashtext(v_reference)::bigint);
    exit when not exists (
      select 1 from public.appointments where booking_reference = v_reference
    );
  end loop;
  return v_reference;
end;
$$;
revoke execute on function public.generate_booking_reference(integer) from public, anon, authenticated;
grant execute on function public.generate_booking_reference(integer) to service_role;

alter table public.appointments add column if not exists booking_reference text;

-- Backfill once: every appointment gets a readable reference. UUIDs and
-- every stored field/relationship remain untouched.
do $$
declare
  r record;
begin
  for r in select id from public.appointments where booking_reference is null order by id
  loop
    update public.appointments
       set booking_reference = public.generate_booking_reference()
     where id = r.id;
  end loop;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.appointments'::regclass
      and conname = 'appointments_booking_reference_format'
  ) then
    alter table public.appointments
      add constraint appointments_booking_reference_format
      check (booking_reference ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$');
  end if;
end;
$$;

create unique index if not exists appointments_booking_reference_key
  on public.appointments (booking_reference);

alter table public.appointments alter column booking_reference set not null;

create or replace function public.ensure_booking_reference()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.booking_reference := public.generate_booking_reference();
  return new;
end;
$$;
revoke execute on function public.ensure_booking_reference() from public, anon, authenticated;
drop trigger if exists appointments_ensure_booking_reference on public.appointments;
create trigger appointments_ensure_booking_reference
  before insert on public.appointments
  for each row
  execute function public.ensure_booking_reference();

create or replace function public.prevent_booking_reference_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.booking_reference is distinct from old.booking_reference then
    raise exception using errcode = 'check_violation', message = 'Booking IDs cannot be changed';
  end if;
  return new;
end;
$$;
revoke execute on function public.prevent_booking_reference_change() from public, anon, authenticated;
drop trigger if exists appointments_booking_reference_immutable on public.appointments;
create trigger appointments_booking_reference_immutable
  before update of booking_reference on public.appointments
  for each row
  execute function public.prevent_booking_reference_change();

-- ---------------------------------------------------------------------------
-- Self-service RPCs: the readable reference joins the UUID as a bearer
-- reference. Lookup order: readable reference (uppercase 8 characters from
-- the unambiguous alphabet) -> legacy UUID -> legacy e-mailed token hash.
-- Response shape is unchanged except for the additional `booking_reference`
-- field (same trust class as the already-returned `id`); the 24-hour cutoff,
-- atomic reschedule rules, and the minimal response are preserved.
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
  v_reference_id uuid;
  v_readable text := btrim(coalesce(p_token, ''));
  v_row record;
  v_editable boolean;
begin
  if upper(v_readable) ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$' then
    v_readable := upper(v_readable);
  else
    v_readable := null;
  end if;
  if p_token ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_reference_id := p_token::uuid;
  end if;
  v_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');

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
    a.appointment_date,
    a.appointment_time,
    a.status,
    a.full_name
  into v_row
    from public.appointments a
    left join public.appointment_access_tokens t on t.appointment_id = a.id
    left join public.doctors d on d.slug = a.doctor
    left join public.services s on s.slug = a.service
   where v_readable is not null and a.booking_reference = v_readable
      or (v_readable is null and v_reference_id is not null and a.id = v_reference_id)
      or (v_readable is null and v_reference_id is null and t.token_hash = v_hash);

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'appointment', null);
  end if;

  v_editable := (v_row.status = 'confirmed' and v_row.starts_at > now() + interval '24 hours');

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'appointment', jsonb_build_object(
      'id', v_row.id,
      'booking_reference', v_row.booking_reference,
      'status', v_row.status,
      'patient_name', v_row.full_name,
      'doctor_slug', v_row.doctor_slug,
      'service_slug', v_row.service_slug,
      'service', coalesce(v_row.service_name_en, v_row.service_slug),
      'service_l10n', jsonb_build_object('ar', v_row.service_name_ar, 'en', v_row.service_name_en),
      'doctor', coalesce(v_row.doctor_name_en, v_row.doctor_slug),
      'doctor_l10n', jsonb_build_object('ar', v_row.doctor_name_ar, 'en', v_row.doctor_name_en),
      'starts_at', to_char(v_row.starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'local_date', (v_row.starts_at at time zone 'Africa/Cairo')::date,
      'local_time', to_char(v_row.starts_at at time zone 'Africa/Cairo', 'HH24:MI'),
      'editable', (v_row.status = 'confirmed' and v_row.starts_at > now() + interval '24 hours')
    )
  );
end;
$$;
revoke execute on function public.self_service_get(text) from public;
grant execute on function public.self_service_get(text) to anon, authenticated;

create or replace function public.self_service_cancel(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_reference_id uuid;
  v_readable text := btrim(coalesce(p_token, ''));
  v_id uuid;
  v_status text;
  v_starts_at timestamptz;
begin
  if upper(v_readable) ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$' then
    v_readable := upper(v_readable);
  else
    v_readable := null;
  end if;
  if p_token ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_reference_id := p_token::uuid;
  end if;
  v_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');

  select a.id, a.status, a.starts_at
    into v_id, v_status, v_starts_at
    from public.appointments a
    left join public.appointment_access_tokens t on t.appointment_id = a.id
   where v_readable is not null and a.booking_reference = v_readable
      or (v_readable is null and v_reference_id is not null and a.id = v_reference_id)
      or (v_readable is null and v_reference_id is null and t.token_hash = v_hash);

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status != 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  if v_starts_at <= now() + interval '24 hours' then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;

  update public.appointments
     set status = 'cancelled'
   where id = v_id;

  -- Cancellation is terminal: drop the token rows so the e-mailed link
  -- becomes single-use and can no longer probe appointment state.
  delete from public.appointment_access_tokens
   where appointment_id = v_id;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_cancel(text) from public;
grant execute on function public.self_service_cancel(text) to anon, authenticated;

create or replace function public.self_service_reschedule(
  p_token text,
  p_start timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_reference_id uuid;
  v_readable text := btrim(coalesce(p_token, ''));
  v_id uuid;
  v_doctor text;
  v_service text;
  v_status text;
  v_old_starts_at timestamptz;
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_ends_at timestamptz;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
begin
  if upper(v_readable) ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$' then
    v_readable := upper(v_readable);
  else
    v_readable := null;
  end if;
  if p_token ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_reference_id := p_token::uuid;
  end if;
  v_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');

  select a.id, a.doctor, a.service, a.status, a.starts_at, a.duration_minutes, a.buffer_minutes
    into v_id, v_doctor, v_service, v_status, v_old_starts_at, v_duration, v_buffer
    from public.appointments a
    left join public.appointment_access_tokens t on t.appointment_id = a.id
   where v_readable is not null and a.booking_reference = v_readable
      or (v_readable is null and v_reference_id is not null and a.id = v_reference_id)
      or (v_readable is null and v_reference_id is null and t.token_hash = v_hash);

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status != 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  if v_old_starts_at <= now() + interval '24 hours' then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;

  -- No assumed duration/buffer: only rows anchored with explicit values can
  -- be moved (never shrink a reservation by inventing a default).
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'not_configured');
  end if;

  perform 1 from public.doctors where slug = v_doctor for update;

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

  v_total_duration := v_duration + v_buffer;
  v_ends_at := p_start + (v_total_duration * interval '1 minute');

  v_dow := extract(dow from v_local_date)::int;
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = v_doctor and exception_date = v_local_date
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed');
  elsif v_exception_kind = 'hours' then
    select exists (
      select 1 from public.schedule_exceptions
       where doctor_slug = v_doctor
         and exception_date = v_local_date
         and kind = 'hours'
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = v_doctor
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
     where doctor = v_doctor
       and id != v_id
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  begin
    update public.appointments
       set starts_at = p_start,
           appointment_date = v_local_date,
           appointment_time = to_char(v_local_cairo, 'HH12:MI AM')
     where id = v_id;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_reschedule(text, timestamptz) from public;
grant execute on function public.self_service_reschedule(text, timestamptz) to anon, authenticated;
