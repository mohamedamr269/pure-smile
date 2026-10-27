-- Instant self-service appointment booking (issue #1, secure scheduling of
-- issue #2).
--
-- Authoritative scheduling model:
--   * Schedule tables guarded by staff-only RLS
--   * Absolute appointment instants (starts_at / ends_at) plus per-appointment
--     duration and buffer so overlap conflicts are computed by the database
--   * Staff-only appointment rows (anonymous users can never read or insert)
--   * A single security-definer RPC that checks availability and reserves the
--     slot in one statement, backed by an exclusion constraint so two
--     concurrent reservations for the same doctor can never both succeed
--   * Public read-only slot listing RPC
--   * Hashed self-service reschedule/cancel tokens delivered by email only
--
-- Automatic booking stays disabled until real schedule data exists: the slot
-- generator returns nothing when a doctor has no weekly hours registered.

create extension if not exists btree_gist;
-- pgcrypto is required to hash self-service tokens. Pin it to the extensions
-- schema (the Supabase convention) and always call extensions.digest fully
-- qualified: every RPC below runs with search_path = '', so an unqualified
-- digest() would fail at runtime.
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Staff accounts: rows are provisioned by an operator (SQL console or service
-- key) after the linked Supabase user has been created. Without a row here,
-- no schedule data or appointment data is editable from the product.
-- ---------------------------------------------------------------------------
create table if not exists public.staff_members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (length(btrim(display_name)) between 2 and 120),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.staff_members enable row level security;
revoke all on table public.staff_members from anon, authenticated;
grant select on table public.staff_members to authenticated;

drop policy if exists "Staff can read own staff row" on public.staff_members;
-- Least privilege, non-recursive: an authenticated user may read ONLY their
-- own roster row (all the staff panel needs). The previous version re-queried
-- staff_members inside its USING clause, which recurses through the same RLS
-- policy ("infinite recursion detected in policy" at runtime). is_staff()
-- below stays the security-definer gate for schedule/appointment access.
create policy "Staff can read own staff row"
  on public.staff_members for select to authenticated
  using (user_id = auth.uid());

create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.staff_members
    where user_id = auth.uid()
      and is_active
  );
$$;
grant execute on function public.is_staff() to anon, authenticated;

-- Public elements of the catalog (service durations & post-service buffer,
-- doctor/service eligibility) are required to choose a doctor/service/time.
alter table public.services add column if not exists buffer_minutes integer;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.services'::regclass and conname = 'services_buffer_minutes_check'
  ) then
    alter table public.services
      add constraint services_buffer_minutes_check
      check (buffer_minutes is null or buffer_minutes >= 0);
  end if;
end;
$$;
alter table public.services
  alter column buffer_minutes drop default;

create table if not exists public.doctor_services (
  doctor_slug text not null references public.doctors (slug) on delete cascade,
  service_slug text not null references public.services (slug) on delete cascade,
  primary key (doctor_slug, service_slug)
);
alter table public.doctor_services enable row level security;
revoke all on table public.doctor_services from anon, authenticated;
grant select on table public.doctor_services to anon, authenticated;

drop policy if exists "Public can read service eligibility" on public.doctor_services;
create policy "Public can read service eligibility"
  on public.doctor_services for select
  to anon, authenticated
  using (exists (
    select 1 from public.doctors d, public.services s2
    where d.slug = doctor_services.doctor_slug and d.is_active
      and s2.slug = doctor_services.service_slug and s2.is_active
  ));

-- Staff-only schedule data. Anonymous users never read these tables directly;
-- callers compute availability through the generated slots function.
create table if not exists public.doctor_weekly_hours (
  id uuid primary key default gen_random_uuid(),
  doctor_slug text not null references public.doctors (slug) on delete cascade,
  weekday smallint not null check (weekday between 0 and 6), -- 0 = Sunday, 6 = Saturday
  starts_at_local time not null,
  ends_at_local time not null check (ends_at_local > starts_at_local),
  unique (doctor_slug, weekday, starts_at_local, ends_at_local)
);

create table if not exists public.schedule_exceptions (
  id uuid primary key default gen_random_uuid(),
  doctor_slug text not null references public.doctors (slug) on delete cascade,
  exception_date date not null,
  kind text not null default 'closed' check (kind in ('closed', 'hours')),
  starts_at_local time check (
    (kind = 'closed' and starts_at_local is null)
    or (kind = 'hours' and starts_at_local is not null)
  ),
  ends_at_local time check (
    (kind = 'closed' and ends_at_local is null)
    or (kind = 'hours' and ends_at_local is not null and ends_at_local > starts_at_local)
  ),
  reason_ar text not null default '',
  reason_en text not null default '',
  unique (doctor_slug, exception_date)
);

do $$
begin
  -- Deduplicate any existing ambiguous rows before adding the unique constraint
  delete from public.schedule_exceptions a
   where a.id not in (
     select distinct on (doctor_slug, exception_date) id
       from public.schedule_exceptions
      order by doctor_slug, exception_date, id
   );

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.schedule_exceptions'::regclass
      and conname = 'schedule_exceptions_doctor_date_unique'
  ) then
    alter table public.schedule_exceptions
      add constraint schedule_exceptions_doctor_date_unique
      unique (doctor_slug, exception_date);
  end if;
end;
$$;

alter table public.doctor_weekly_hours enable row level security;
alter table public.schedule_exceptions enable row level security;
revoke all on table public.doctor_weekly_hours, public.schedule_exceptions from anon, authenticated;
grant all on table public.doctor_weekly_hours, public.schedule_exceptions to authenticated;
grant all on table public.doctor_services to authenticated;
grant update, insert, delete on table public.services to authenticated;

-- Hygiene: Postgres grants EXECUTE on functions to PUBLIC by default. The
-- earlier catalog migration also granted anon column-level INSERT on
-- appointments; both must go. Only the RPCs below re-grant execute to the
-- roles they serve, and appointment access itself goes through RLS
-- policies, so anonymous visitors can only use the public catalog and the
-- availability/booking RPCs (issue #2: staff-only management writes).
revoke execute on function public.is_staff() from public;
revoke all on table public.appointments from anon, authenticated;
revoke insert (full_name, phone, email, service, doctor, appointment_date, appointment_time, notes)
  on table public.appointments from anon, authenticated;

drop policy if exists "Staff manage weekly hours" on public.doctor_weekly_hours;
create policy "Staff manage weekly hours"
  on public.doctor_weekly_hours for all to authenticated
  using (public.is_staff())
  with check (public.is_staff());

drop policy if exists "Staff manage schedule exceptions" on public.schedule_exceptions;
create policy "Staff manage schedule exceptions"
  on public.schedule_exceptions for all to authenticated
  using (public.is_staff())
  with check (public.is_staff());

drop policy if exists "Staff manage services" on public.services;
create policy "Staff manage services"
  on public.services for all to authenticated
  using (public.is_staff())
  with check (public.is_staff());

drop policy if exists "Staff manage doctor services" on public.doctor_services;
create policy "Staff manage doctor services"
  on public.doctor_services for all to authenticated
  using (public.is_staff())
  with check (public.is_staff());

-- ---------------------------------------------------------------------------
-- Appointment rows: absolute reservation intervals.
-- starts_at is stored as an absolute instant; Cairo date and time are derived.
-- ---------------------------------------------------------------------------
alter table public.appointments
  add column if not exists starts_at timestamptz,
  add column if not exists duration_minutes integer,
  add column if not exists buffer_minutes integer,
  add column if not exists needs_reconciliation boolean not null default false;

-- ends_at is an attribute of the reservation, not a tunable field (issue #2).
-- A stored generated column was rejected by this Postgres server
-- ("generation expression is not immutable", SQLSTATE 42P17), so ends_at is
-- a normal nullable column maintained by a BEFORE INSERT OR UPDATE trigger:
-- the database recomputes it on every write (booking RPC, legacy backfill,
-- staff reschedule, self-service reschedule, direct staff edits), so no
-- client can leave it inconsistent or alter it directly. It stays NULL when
-- the row has no anchored start/duration yet.
alter table public.appointments
  add column if not exists ends_at timestamptz;

create or replace function public.ensure_ends_at()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.ends_at := case
    when new.starts_at is not null and new.duration_minutes is not null
      then new.starts_at
             + ((new.duration_minutes + coalesce(new.buffer_minutes, 0)) * interval '1 minute')
    else null
  end;
  return new;
end;
$$;
revoke execute on function public.ensure_ends_at() from public, anon, authenticated;
-- Trigger invocation follows the executing statement's RLS/table grants and
-- runs as the function owner, so no extra EXECUTE grants are given.

drop trigger if exists appointments_ensure_ends_at on public.appointments;
create trigger appointments_ensure_ends_at
  before insert or update on public.appointments
  for each row
  execute function public.ensure_ends_at();

-- Backfill existing anchored rows safely: touch-only updates make the
-- BEFORE UPDATE trigger recompute ends_at for every anchored row (no-op
-- column write still fires the row trigger and rewrites the row); rows
-- without an absolute start/duration are left untouched.
do $$
begin
  update public.appointments
     set starts_at = starts_at
   where starts_at is not null
     and duration_minutes is not null;
end;
$$;
-- Note on `coalesce(buffer_minutes, 0)` in the trigger: this is a
-- reservation FLOOR used by the overlap exclusion constraint, not a default
-- buffer. No positive buffer is ever assumed. If ends_at were left NULL when
-- buffer is unset, the `ends_at is not null` predicate of the exclusion
-- constraint would drop the row from conflict checking entirely (it would
-- silently disappear), which issue #2 forbids. Unset-buffer services are
-- simply never bookable online (the RPCs require both duration and buffer
-- explicitly), and the legacy migration refuses to anchor without an
-- explicit buffer.

-- Exclusion constraint to guarantee no overlapping confirmed appointments for the same doctor
alter table public.appointments
  drop constraint if exists appointments_no_doctor_overlap;

alter table public.appointments
  add constraint appointments_no_doctor_overlap
  exclude using gist (
    doctor with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  )
  where (status in ('confirmed', 'pending') and starts_at is not null and ends_at is not null);

-- Disallow public / anon from reading or inserting directly into appointments
drop policy if exists "Public can submit appointments" on public.appointments;
drop policy if exists "Staff manage appointments" on public.appointments;

revoke all on table public.appointments from anon, authenticated;
grant select, insert, update, delete on table public.appointments to authenticated;

create policy "Staff manage appointments"
  on public.appointments for all to authenticated
  using (public.is_staff())
  with check (public.is_staff());

-- ---------------------------------------------------------------------------
-- Legacy-row anchor backfill (runnable function, issue #2)
-- Rows created by the old enquiry flow carry a Cairo wall-clock date/time but
-- no absolute instant. First map known legacy doctor and service display names
-- to catalog slugs. Anchor them onto the reservation timeline so online
-- capacity accounts for them. When the legacy time (or the linked service
-- duration/buffer) cannot be resolved, or if an unresolvable conflict occurs,
-- the doctor's entire Cairo day is blocked via schedule_exceptions rather
-- than risking double-booking. Any unresolvable row is left unanchored and
-- flagged for staff reconciliation via the persistent needs_reconciliation
-- marker (a NOTICE is not a staff-facing signal); rows are never deleted and
-- unrecognized doctor/service names are never overwritten, so unrecognized
-- legacy appointments cannot silently disappear from conflict checks.
--
-- The logic lives in an idempotent security-definer function (instead of an
-- inline script) so operators can re-run reconciliation after fixing the
-- catalog, and so isolated integration tests can exercise the exact same
-- behavior through the Supabase API boundary. It rewrites appointment rows
-- and can close schedule days, so it is reserved for operator/service-role
-- execution only (issue #2: authorized staff manage schedules through the
-- product; bulk migration is an operator operation, never an in-app one).
-- ---------------------------------------------------------------------------
create or replace function public.migrate_legacy_appointments()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_legacy_time time;
  v_duration int;
  v_buffer int;
  v_doctor_exists boolean;
begin
  -- Map recognized legacy doctor display names to catalog slugs (never
  -- touching rows already stored as slugs).
  update public.appointments a
     set doctor = d.slug
    from public.doctors d
   where a.doctor is not null
     and a.doctor != d.slug
     and (
       btrim(lower(a.doctor)) = btrim(lower(d.name_en))
       or btrim(a.doctor) = btrim(d.name_ar)
       or (d.slug = 'dr-mariam-ahmed' and btrim(lower(a.doctor)) in ('dr. sarah mitchell', 'dr sarah mitchell', 'sarah mitchell', 'dr-sarah-mitchell'))
     );

  -- Map recognized legacy service display names to catalog slugs.
  update public.appointments a
     set service = s.slug
    from public.services s
   where a.service is not null
     and a.service != s.slug
     and (
       btrim(lower(a.service)) = btrim(lower(s.name_en))
       or btrim(a.service) = btrim(s.name_ar)
     );

  for r in
    select id, doctor, service, appointment_date, appointment_time
      from public.appointments
     where starts_at is null
       and appointment_date is not null
       and status in ('confirmed', 'pending')
  loop
    v_doctor_exists := exists (
      select 1 from public.doctors where slug = r.doctor
    );

    v_legacy_time := null;
    if r.appointment_time is not null then
      begin
        v_legacy_time := btrim(r.appointment_time)::time;
      exception when others then
        begin
          v_legacy_time := to_timestamp(btrim(r.appointment_time), 'HH12:MI AM')::time;
        exception when others then
          v_legacy_time := null;
        end;
      end;
    end if;

    v_duration := null;
    v_buffer := null;
    if r.service is not null then
      select duration_minutes, buffer_minutes
        into v_duration, v_buffer
        from public.services
       where slug = r.service
       limit 1;
    end if;

    -- Anchoring requires EXPLICIT configuration of both duration and buffer
    -- (issue #2: never assume either). A known-doctor legacy visit whose
    -- service lacks duration>0 or a non-negative buffer cannot be anchored
    -- safely; it stays unanchored and the doctor's Cairo day closes for
    -- reconciliation until staff complete the service configuration and
    -- re-run this migration. Every legacy row that cannot be safely anchored
    -- gets needs_reconciliation = true, a persistent staff-facing marker
    -- (NOTICE alone is not a staff signal); a successful anchor clears it.
    if v_doctor_exists and v_legacy_time is not null
       and v_duration is not null and v_duration > 0
       and v_buffer is not null and v_buffer >= 0 then
      begin
        update public.appointments
           set starts_at = (r.appointment_date + v_legacy_time) at time zone 'Africa/Cairo',
               duration_minutes = v_duration,
               buffer_minutes = v_buffer,
               needs_reconciliation = false
         where id = r.id;
      exception
        when exclusion_violation then
          -- Conflicting legacy appointment: leave unanchored, flag it, and
          -- safely close doctor's day
          update public.appointments set needs_reconciliation = true where id = r.id;
          insert into public.schedule_exceptions (doctor_slug, exception_date, kind, reason_ar, reason_en)
          values (r.doctor, r.appointment_date, 'closed', 'مطلوب مراجعة: تعارض موعد سابق', 'Reconciliation required: conflicting legacy appointment')
          on conflict (doctor_slug, exception_date) do update
            set kind = 'closed', starts_at_local = null, ends_at_local = null, reason_en = excluded.reason_en;
          raise notice 'Legacy appointment % on % for doctor % requires reconciliation due to overlap conflict', r.id, r.appointment_date, r.doctor;
      end;
    elsif v_doctor_exists then
      -- Unparseable time, or incomplete service configuration (duration or
      -- buffer missing): flag the row, close the entire day for that doctor
      -- so online booking cannot double-book while it awaits reconciliation.
      update public.appointments set needs_reconciliation = true where id = r.id;
      insert into public.schedule_exceptions (doctor_slug, exception_date, kind, reason_ar, reason_en)
      values (r.doctor, r.appointment_date, 'closed', 'مطلوب مراجعة: موعد قديم غير محدد بدقة', 'Reconciliation required: unparsed legacy appointment')
      on conflict (doctor_slug, exception_date) do update
        set kind = 'closed', starts_at_local = null, ends_at_local = null, reason_en = excluded.reason_en;
      raise notice 'Legacy appointment % on % for doctor % requires reconciliation: unparsed time or incomplete service configuration', r.id, r.appointment_date, r.doctor;
    else
      -- Doctor could not be mapped to any catalog doctor: the row stays in
      -- place (staff-visible), keeps its original name untouched, and is
      -- flagged for manual reconciliation. We cannot safely block capacity
      -- for a doctor we do not know.
      update public.appointments set needs_reconciliation = true where id = r.id;
      raise notice 'Legacy appointment % on % has unknown doctor %; requires reconciliation', r.id, r.appointment_date, r.doctor;
    end if;
  end loop;
end;
$$;
revoke execute on function public.migrate_legacy_appointments() from public, anon, authenticated;
grant execute on function public.migrate_legacy_appointments() to service_role;

do $$
begin
  perform public.migrate_legacy_appointments();
end;
$$;

-- ---------------------------------------------------------------------------
-- Self-service access tokens
-- ---------------------------------------------------------------------------
create table if not exists public.appointment_access_tokens (
  token_hash text primary key,
  appointment_id uuid not null references public.appointments (id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.appointment_access_tokens enable row level security;
revoke all on table public.appointment_access_tokens from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Availability computation RPC (available_slots)
-- ---------------------------------------------------------------------------
create or replace function public.available_slots(
  p_doctor text,
  p_service text,
  p_day date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_cairo_today date;
  v_cairo_max date;
  v_min_start timestamptz;
  v_max_start timestamptz;
  v_dow int;
  v_has_hours boolean;
  v_exception_kind text;
  v_win record;
  v_slot_local_time time;
  v_start_min int;
  v_slot_starts_at timestamptz;
  v_slot_ends_at timestamptz;
  v_slots jsonb := '[]'::jsonb;
begin
  -- Validate doctor
  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'slots', '[]'::jsonb);
  end if;

  -- Validate service, duration and buffer (both must be explicitly set; no default buffer)
  select duration_minutes, buffer_minutes
    into v_duration, v_buffer
    from public.services
   where slug = p_service and is_active;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'slots', '[]'::jsonb);
  end if;

  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'no_duration', 'slots', '[]'::jsonb);
  end if;

  -- Check doctor offers service
  if not exists (
    select 1 from public.doctor_services
    where doctor_slug = p_doctor and service_slug = p_service
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_offered', 'slots', '[]'::jsonb);
  end if;

  -- Date range check (30 days from Cairo today)
  v_cairo_today := (now() at time zone 'Africa/Cairo')::date;
  v_cairo_max := ((now() + interval '30 days') at time zone 'Africa/Cairo')::date;

  if p_day < v_cairo_today or p_day > v_cairo_max then
    return jsonb_build_object('ok', false, 'code', 'out_of_range', 'slots', '[]'::jsonb);
  end if;

  -- Check if doctor has weekly hours at all (automatic booking disabled when schedule absent)
  select exists (
    select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor
  ) into v_has_hours;

  if not v_has_hours then
    return jsonb_build_object('ok', false, 'code', 'not_published', 'slots', '[]'::jsonb);
  end if;

  -- Check exceptions for p_day
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = p_doctor
     and exception_date = p_day
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed', 'slots', '[]'::jsonb);
  end if;

  v_total_duration := v_duration + v_buffer;
  v_min_start := now() + interval '2 hours';
  v_max_start := now() + interval '30 days';
  v_dow := extract(dow from p_day)::int;

  if v_exception_kind = 'hours' then
    for v_win in
      select starts_at_local, ends_at_local
        from public.schedule_exceptions
       where doctor_slug = p_doctor
         and exception_date = p_day
         and kind = 'hours'
       order by starts_at_local
    loop
      v_slot_local_time := v_win.starts_at_local;
      -- Snap the first candidate up onto the 15-minute grid (bookings start
      -- on :00/:15/:30/:45 even when a window begins mid-grid or mid-minute).
      v_start_min := (
        floor(extract(hour from v_slot_local_time)::numeric) * 60
        + floor(extract(minute from v_slot_local_time)::numeric)
      )::int;
      if v_start_min % 15 != 0
         or extract(second from v_slot_local_time)::numeric > 0 then
        v_start_min := ((v_start_min / 15) + 1) * 15;
      end if;
      if v_start_min < 1440 then
        v_slot_local_time := time '00:00' + (v_start_min * interval '1 minute');
      else
        -- Window starts after midnight: nothing bookable on this date.
        v_slot_local_time := null;
      end if;
      while v_slot_local_time + (v_total_duration * interval '1 minute') <= v_win.ends_at_local loop
        v_slot_starts_at := (p_day + v_slot_local_time) at time zone 'Africa/Cairo';
        v_slot_ends_at := v_slot_starts_at + (v_total_duration * interval '1 minute');

        if v_slot_starts_at >= v_min_start and v_slot_starts_at <= v_max_start then
          if not exists (
            select 1 from public.appointments a
             where a.doctor = p_doctor
               and a.status in ('confirmed', 'pending')
               and a.starts_at is not null
               and a.ends_at is not null
               and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(v_slot_starts_at, v_slot_ends_at, '[)')
          ) then
            v_slots := v_slots || jsonb_build_object(
              'start', to_char(v_slot_starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
              'label', to_char(v_slot_local_time, 'HH24:MI')
            );
          end if;
        end if;

        v_slot_local_time := v_slot_local_time + interval '15 minutes';
      end loop;
    end loop;
  else
    for v_win in
      select starts_at_local, ends_at_local
        from public.doctor_weekly_hours
       where doctor_slug = p_doctor
         and weekday = v_dow
       order by starts_at_local
    loop
      v_slot_local_time := v_win.starts_at_local;
      -- Snap the first candidate up onto the 15-minute grid (bookings start
      -- on :00/:15/:30/:45 even when a window begins mid-grid or mid-minute).
      v_start_min := (
        floor(extract(hour from v_slot_local_time)::numeric) * 60
        + floor(extract(minute from v_slot_local_time)::numeric)
      )::int;
      if v_start_min % 15 != 0
         or extract(second from v_slot_local_time)::numeric > 0 then
        v_start_min := ((v_start_min / 15) + 1) * 15;
      end if;
      if v_start_min < 1440 then
        v_slot_local_time := time '00:00' + (v_start_min * interval '1 minute');
      else
        -- Window starts after midnight: nothing bookable on this date.
        v_slot_local_time := null;
      end if;
      while v_slot_local_time + (v_total_duration * interval '1 minute') <= v_win.ends_at_local loop
        v_slot_starts_at := (p_day + v_slot_local_time) at time zone 'Africa/Cairo';
        v_slot_ends_at := v_slot_starts_at + (v_total_duration * interval '1 minute');

        if v_slot_starts_at >= v_min_start and v_slot_starts_at <= v_max_start then
          if not exists (
            select 1 from public.appointments a
             where a.doctor = p_doctor
               and a.status in ('confirmed', 'pending')
               and a.starts_at is not null
               and a.ends_at is not null
               and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(v_slot_starts_at, v_slot_ends_at, '[)')
          ) then
            v_slots := v_slots || jsonb_build_object(
              'start', to_char(v_slot_starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
              'label', to_char(v_slot_local_time, 'HH24:MI')
            );
          end if;
        end if;

        v_slot_local_time := v_slot_local_time + interval '15 minutes';
      end loop;
    end loop;
  end if;

  if jsonb_array_length(v_slots) = 0 then
    return jsonb_build_object('ok', false, 'code', 'no_slots', 'slots', '[]'::jsonb);
  end if;

  return jsonb_build_object('ok', true, 'code', null, 'slots', v_slots);
end;
$$;
revoke execute on function public.available_slots(text, text, date) from public;
grant execute on function public.available_slots(text, text, date) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Atomic booking reservation RPC (book_appointment)
-- ---------------------------------------------------------------------------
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
declare
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_ends_at timestamptz;
  v_appointment_id uuid;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
  v_doctor_name text;
  v_service_name text;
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

  -- Lock doctor row to serialize reservations for this doctor
  select name_en into v_doctor_name
    from public.doctors
   where slug = p_doctor and is_active
     for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  select name_en, duration_minutes, buffer_minutes
    into v_service_name, v_duration, v_buffer
    from public.services
   where slug = p_service and is_active;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'no_duration');
  end if;

  -- Issue #2: online booking stays disabled until the doctor's recurring
  -- weekly hours are published by staff. No schedule -> no booking, whatever
  -- the requested day.
  if not exists (
    select 1 from public.doctor_weekly_hours where doctor_slug = p_doctor
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_published');
  end if;

  if not exists (
    select 1 from public.doctor_services
     where doctor_slug = p_doctor and service_slug = p_service
  ) then
    return jsonb_build_object('ok', false, 'code', 'not_offered');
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

  v_total_duration := v_duration + v_buffer;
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

  begin
    insert into public.appointments (
      full_name,
      phone,
      email,
      service,
      doctor,
      appointment_date,
      appointment_time,
      notes,
      status,
      starts_at,
      duration_minutes,
      buffer_minutes
    ) values (
      btrim(p_full_name),
      btrim(p_phone),
      nullif(btrim(p_email), ''),
      p_service,
      p_doctor,
      v_local_date,
      to_char(v_local_cairo, 'HH12:MI AM'),
      nullif(btrim(p_notes), ''),
      'confirmed',
      p_start,
      v_duration,
      v_buffer
    )
    returning id into v_appointment_id;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  return jsonb_build_object('ok', true, 'code', null, 'id', v_appointment_id);
end;
$$;
revoke execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) from public;
grant execute on function public.book_appointment(text, text, timestamptz, text, text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Self-service appointment token RPCs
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
  v_editable boolean;
begin
  v_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');

  select
    a.id,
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
  from public.appointment_access_tokens t
  join public.appointments a on a.id = t.appointment_id
  left join public.doctors d on d.slug = a.doctor
  left join public.services s on s.slug = a.service
  where t.token_hash = v_hash;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'appointment', null);
  end if;

  v_editable := (v_row.status = 'confirmed' and v_row.starts_at > now() + interval '24 hours');

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'appointment', jsonb_build_object(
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
  v_id uuid;
  v_status text;
  v_starts_at timestamptz;
begin
  v_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');

  select a.id, a.status, a.starts_at
    into v_id, v_status, v_starts_at
    from public.appointment_access_tokens t
    join public.appointments a on a.id = t.appointment_id
   where t.token_hash = v_hash;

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
   where token_hash = v_hash;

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
  v_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');

  select a.id, a.doctor, a.service, a.status, a.starts_at, a.duration_minutes, a.buffer_minutes
    into v_id, v_doctor, v_service, v_status, v_old_starts_at, v_duration, v_buffer
    from public.appointment_access_tokens t
    join public.appointments a on a.id = t.appointment_id
   where t.token_hash = v_hash;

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

-- ---------------------------------------------------------------------------
-- Staff-authoritative reschedule RPC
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
  v_doctor text;
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_ends_at timestamptz;
  v_local_cairo timestamp;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  select doctor, duration_minutes, buffer_minutes
    into v_doctor, v_duration, v_buffer
    from public.appointments
   where id = p_id;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  -- Issue #2: no assumed hours. A legacy row whose duration/buffer was never
  -- anchored cannot be moved until staff reconcile it: anchoring it silently
  -- with an invented 45-minute duration would corrupt conflict checks.
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'not_configured');
  end if;

  v_total_duration := v_duration + v_buffer;
  v_ends_at := p_start + (v_total_duration * interval '1 minute');
  v_local_cairo := p_start at time zone 'Africa/Cairo';

  if exists (
    select 1 from public.appointments
     where doctor = v_doctor
       and id != p_id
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
           appointment_date = v_local_cairo::date,
           appointment_time = to_char(v_local_cairo, 'HH12:MI AM'),
           status = 'confirmed'
     where id = p_id;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.staff_reschedule(uuid, timestamptz) from public, anon;
grant execute on function public.staff_reschedule(uuid, timestamptz) to authenticated;
