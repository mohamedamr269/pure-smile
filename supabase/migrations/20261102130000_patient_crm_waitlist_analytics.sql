-- Patient CRM history and contact logs (issue #50), Waitlist management (issue #51),
-- and Admin clinic analytics (issue #52).

-- ---------------------------------------------------------------------------
-- 1. Patient Records Demographics & Administrative Notes (issue #50)
-- ---------------------------------------------------------------------------
alter table public.patient_records
  add column if not exists date_of_birth date check (date_of_birth is null or date_of_birth >= '1900-01-01'),
  add column if not exists gender text check (gender is null or gender in ('male', 'female', 'other'));

-- Demographic changes must use the validating RPC; existing staff booking
-- code creates records through a server-side function.
revoke update, delete on table public.patient_records from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Patient Contact Logs (issue #50)
-- ---------------------------------------------------------------------------
create table if not exists public.patient_contact_logs (
  id uuid primary key default gen_random_uuid(),
  patient_record_id uuid not null references public.patient_records (id) on delete cascade,
  contact_time timestamptz not null default now(),
  channel text not null check (channel in ('phone', 'email', 'whatsapp', 'in_person', 'sms', 'other')),
  direction text not null check (direction in ('inbound', 'outbound')),
  summary text not null check (length(btrim(summary)) between 1 and 1000),
  staff_id uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_patient_contact_logs_patient on public.patient_contact_logs (patient_record_id, contact_time desc);

alter table public.patient_contact_logs enable row level security;
revoke all on table public.patient_contact_logs from anon, authenticated;

drop policy if exists "Staff can view contact logs" on public.patient_contact_logs;
create policy "Staff can view contact logs"
  on public.patient_contact_logs for select to authenticated
  using (public.is_staff());

drop policy if exists "Staff can create contact logs" on public.patient_contact_logs;
create policy "Staff can create contact logs"
  on public.patient_contact_logs for insert to authenticated
  with check (public.is_staff());

create or replace function public.audit_patient_contact_log()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.staff_id is null then
    new.staff_id := auth.uid();
  end if;
  new.created_at := now();
  return new;
end;
$$;
revoke execute on function public.audit_patient_contact_log() from public, anon, authenticated;

drop trigger if exists patient_contact_logs_audit on public.patient_contact_logs;
create trigger patient_contact_logs_audit
  before insert on public.patient_contact_logs
  for each row
  execute function public.audit_patient_contact_log();

-- ---------------------------------------------------------------------------
-- 3. Patient Administrative Notes Log (issue #50)
-- ---------------------------------------------------------------------------
create table if not exists public.patient_admin_notes (
  id uuid primary key default gen_random_uuid(),
  patient_record_id uuid not null references public.patient_records (id) on delete cascade,
  note text not null check (length(btrim(note)) between 1 and 2000),
  staff_id uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_patient_admin_notes_patient on public.patient_admin_notes (patient_record_id, created_at desc);

alter table public.patient_admin_notes enable row level security;
revoke all on table public.patient_admin_notes from anon, authenticated;

drop policy if exists "Staff can view admin notes" on public.patient_admin_notes;
create policy "Staff can view admin notes"
  on public.patient_admin_notes for select to authenticated
  using (public.is_staff());

drop policy if exists "Staff can create admin notes" on public.patient_admin_notes;
create policy "Staff can create admin notes"
  on public.patient_admin_notes for insert to authenticated
  with check (public.is_staff());

create or replace function public.audit_patient_admin_note()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.staff_id is null then
    new.staff_id := auth.uid();
  end if;
  new.created_at := now();
  return new;
end;
$$;
revoke execute on function public.audit_patient_admin_note() from public, anon, authenticated;

drop trigger if exists patient_admin_notes_audit on public.patient_admin_notes;
create trigger patient_admin_notes_audit
  before insert on public.patient_admin_notes
  for each row
  execute function public.audit_patient_admin_note();

-- ---------------------------------------------------------------------------
-- 4. Waitlist Requests (issue #51)
-- ---------------------------------------------------------------------------
create table if not exists public.waitlist_requests (
  id uuid primary key default gen_random_uuid(),
  patient_record_id uuid not null references public.patient_records (id) on delete cascade,
  doctor_slug text not null references public.doctors (slug) on delete cascade,
  services text[] not null check (array_length(services, 1) > 0),
  preferred_date_start date,
  preferred_date_end date,
  preferred_time_of_day text not null default 'any' check (preferred_time_of_day in ('any', 'morning', 'afternoon', 'evening')),
  notes text not null default '' check (length(notes) <= 1000),
  status text not null default 'waiting' check (status in ('waiting', 'offered', 'booked', 'withdrawn', 'expired')),
  offered_slot timestamptz,
  offered_at timestamptz,
  offered_by uuid references auth.users (id) on delete set null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (preferred_date_start is null or preferred_date_end is null or preferred_date_start <= preferred_date_end)
);

create index if not exists idx_waitlist_requests_status on public.waitlist_requests (status, created_at desc);
create index if not exists idx_waitlist_requests_doctor on public.waitlist_requests (doctor_slug, status);
create index if not exists idx_waitlist_requests_patient on public.waitlist_requests (patient_record_id);

alter table public.waitlist_requests enable row level security;
-- Direct table writes from client are intentionally blocked; all mutations go
-- through security-definer RPCs (staff_create_waitlist_request,
-- submit_waitlist_request, staff_update_waitlist_status) which enforce the
-- server-side state machine and role checks.
revoke all on table public.waitlist_requests from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. RPC: Get Full Patient Profile with History, Notes, and Contact Log (issue #50)
-- ---------------------------------------------------------------------------
create or replace function public.get_patient_profile(p_patient_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_patient record;
  v_appointments jsonb;
  v_contact_logs jsonb;
  v_notes jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  select id, patient_code, full_name, phone, email, date_of_birth, gender, created_at, updated_at
    into v_patient
    from public.patient_records
   where id = p_patient_id;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  -- Load all appointments for this patient with itemized services
  select coalesce(jsonb_agg(appt_json order by appt_json ->> 'starts_at' desc), '[]'::jsonb)
    into v_appointments
    from (
      select jsonb_build_object(
        'id', a.id,
        'booking_reference', a.booking_reference,
        'doctor', a.doctor,
        'doctor_name_ar', coalesce(d.name_ar, a.doctor),
        'doctor_name_en', coalesce(d.name_en, a.doctor),
        'service', a.service,
        'starts_at', a.starts_at,
        'ends_at', a.ends_at,
        'status', a.status,
        'duration_minutes', a.duration_minutes,
        'buffer_minutes', a.buffer_minutes,
        'appointment_date', a.appointment_date,
        'appointment_time', a.appointment_time,
        'created_at', a.created_at,
        'services', coalesce(
          (
            select jsonb_agg(
              jsonb_build_object(
                'service', aps.service,
                'position', aps.position,
                'duration_minutes', aps.duration_minutes,
                'buffer_minutes', aps.buffer_minutes,
                'name_ar', coalesce(s.name_ar, aps.service),
                'name_en', coalesce(s.name_en, aps.service)
              ) order by aps.position
            )
            from public.appointment_services aps
            left join public.services s on s.slug = aps.service
            where aps.appointment_id = a.id
          ),
          case
            when a.service is not null then
              jsonb_build_array(
                jsonb_build_object(
                  'service', a.service,
                  'position', 0,
                  'duration_minutes', a.duration_minutes,
                  'buffer_minutes', a.buffer_minutes,
                  'name_ar', coalesce((select s2.name_ar from public.services s2 where s2.slug = a.service), a.service),
                  'name_en', coalesce((select s2.name_en from public.services s2 where s2.slug = a.service), a.service)
                )
              )
            else '[]'::jsonb
          end
        )
      ) as appt_json
      from public.appointments a
      left join public.doctors d on d.slug = a.doctor
      where a.patient_record_id = p_patient_id
    ) sub;

  -- Load contact logs with staff author display
  select coalesce(jsonb_agg(cl_json order by cl_json ->> 'contact_time' desc), '[]'::jsonb)
    into v_contact_logs
    from (
      select jsonb_build_object(
        'id', cl.id,
        'contact_time', cl.contact_time,
        'channel', cl.channel,
        'direction', cl.direction,
        'summary', cl.summary,
        'staff_id', cl.staff_id,
        'staff_name', coalesce(sm.display_name, 'Staff'),
        'created_at', cl.created_at
      ) as cl_json
      from public.patient_contact_logs cl
      left join public.staff_members sm on sm.user_id = cl.staff_id
      where cl.patient_record_id = p_patient_id
    ) cl_sub;

  -- Load admin notes with staff author display
  select coalesce(jsonb_agg(n_json order by n_json ->> 'created_at' desc), '[]'::jsonb)
    into v_notes
    from (
      select jsonb_build_object(
        'id', an.id,
        'note', an.note,
        'staff_id', an.staff_id,
        'staff_name', coalesce(sm.display_name, 'Staff'),
        'created_at', an.created_at
      ) as n_json
      from public.patient_admin_notes an
      left join public.staff_members sm on sm.user_id = an.staff_id
      where an.patient_record_id = p_patient_id
    ) n_sub;

  return jsonb_build_object(
    'ok', true,
    'patient', jsonb_build_object(
      'id', v_patient.id,
      'patient_code', v_patient.patient_code,
      'full_name', v_patient.full_name,
      'phone', v_patient.phone,
      'email', v_patient.email,
      'date_of_birth', v_patient.date_of_birth,
      'gender', v_patient.gender,
      'created_at', v_patient.created_at,
      'updated_at', v_patient.updated_at
    ),
    'appointments', v_appointments,
    'contact_logs', v_contact_logs,
    'notes', v_notes
  );
end;
$$;
revoke execute on function public.get_patient_profile(uuid) from public, anon;
grant execute on function public.get_patient_profile(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 6. RPC: Update Patient Profile & Demographics (issue #50)
-- ---------------------------------------------------------------------------
-- Remove the earlier draft overload so callers cannot keep using the direct
-- admin_notes write path after this migration is applied.
drop function if exists public.update_patient_profile(uuid, text, text, text, date, text, text);

create or replace function public.update_patient_profile(
  p_patient_id uuid,
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_date_of_birth date default null,
  p_gender text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_full_name text;
  v_phone text;
  v_email text;
  v_gender text;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  v_full_name := btrim(coalesce(p_full_name, ''));
  v_phone := btrim(coalesce(p_phone, ''));
  v_email := nullif(btrim(coalesce(p_email, '')), '');
  v_gender := nullif(lower(btrim(coalesce(p_gender, ''))), '');

  if length(v_full_name) < 2 then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;
  if length(v_phone) < 6 then
    return jsonb_build_object('ok', false, 'code', 'invalid_phone');
  end if;
  if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;
  if p_date_of_birth is not null and (p_date_of_birth > current_date or p_date_of_birth < '1900-01-01') then
    return jsonb_build_object('ok', false, 'code', 'invalid_dob');
  end if;
  if v_gender is not null and v_gender not in ('male', 'female', 'other') then
    return jsonb_build_object('ok', false, 'code', 'invalid_gender');
  end if;

  update public.patient_records
     set full_name = v_full_name,
         phone = v_phone,
         email = v_email,
         date_of_birth = p_date_of_birth,
         gender = v_gender,
         updated_at = now()
   where id = p_patient_id;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.update_patient_profile(uuid, text, text, text, date, text) from public, anon;
grant execute on function public.update_patient_profile(uuid, text, text, text, date, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 7. RPC: Add Contact Log & Note (issue #50)
-- ---------------------------------------------------------------------------
create or replace function public.add_patient_contact_log(
  p_patient_record_id uuid,
  p_channel text,
  p_direction text,
  p_summary text,
  p_contact_time timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_channel text;
  v_direction text;
  v_summary text;
  v_id uuid;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  v_channel := lower(btrim(coalesce(p_channel, '')));
  v_direction := lower(btrim(coalesce(p_direction, '')));
  v_summary := btrim(coalesce(p_summary, ''));

  if v_channel not in ('phone', 'email', 'whatsapp', 'in_person', 'sms', 'other') then
    return jsonb_build_object('ok', false, 'code', 'invalid_channel');
  end if;
  if v_direction not in ('inbound', 'outbound') then
    return jsonb_build_object('ok', false, 'code', 'invalid_direction');
  end if;
  if length(v_summary) < 1 or length(v_summary) > 1000 then
    return jsonb_build_object('ok', false, 'code', 'invalid_summary');
  end if;

  insert into public.patient_contact_logs (
    patient_record_id, channel, direction, summary, contact_time, staff_id
  ) values (
    p_patient_record_id, v_channel, v_direction, v_summary, coalesce(p_contact_time, now()), auth.uid()
  ) returning id into v_id;

  return jsonb_build_object('ok', true, 'id', v_id);
end;
$$;
revoke execute on function public.add_patient_contact_log(uuid, text, text, text, timestamptz) from public, anon;
grant execute on function public.add_patient_contact_log(uuid, text, text, text, timestamptz) to authenticated;

create or replace function public.add_patient_admin_note(
  p_patient_record_id uuid,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_note text;
  v_id uuid;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  v_note := btrim(coalesce(p_note, ''));
  if length(v_note) < 1 or length(v_note) > 2000 then
    return jsonb_build_object('ok', false, 'code', 'invalid_note');
  end if;

  insert into public.patient_admin_notes (
    patient_record_id, note, staff_id
  ) values (
    p_patient_record_id, v_note, auth.uid()
  ) returning id into v_id;

  return jsonb_build_object('ok', true, 'id', v_id);
end;
$$;
revoke execute on function public.add_patient_admin_note(uuid, text) from public, anon;
grant execute on function public.add_patient_admin_note(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 8. RPC: Waitlist Submission & Staff Management (issue #51)
-- ---------------------------------------------------------------------------
create or replace function public.submit_waitlist_request(
  p_doctor text,
  p_services text[],
  p_full_name text,
  p_phone text,
  p_email text default null,
  p_preferred_date_start date default null,
  p_preferred_date_end date default null,
  p_preferred_time_of_day text default 'any',
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_full_name text;
  v_phone text;
  v_norm_phone text;
  v_email text;
  v_patient_id uuid;
  v_match_count int;
  v_match record;
  v_cand record;
  v_waitlist_id uuid;
  v_validation jsonb;
  v_time_pref text;
begin
  v_full_name := btrim(coalesce(p_full_name, ''));
  v_phone := btrim(coalesce(p_phone, ''));
  v_email := nullif(btrim(coalesce(p_email, '')), '');
  v_time_pref := lower(btrim(coalesce(p_preferred_time_of_day, 'any')));

  if length(v_full_name) < 2 then return jsonb_build_object('ok', false, 'code', 'invalid_name'); end if;
  if length(v_phone) < 6 then return jsonb_build_object('ok', false, 'code', 'invalid_phone'); end if;
  if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;
  if v_time_pref not in ('any', 'morning', 'afternoon', 'evening') then
    v_time_pref := 'any';
  end if;
  if p_preferred_date_start is not null and p_preferred_date_end is not null and p_preferred_date_start > p_preferred_date_end then
    return jsonb_build_object('ok', false, 'code', 'invalid_dates');
  end if;

  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;

  v_norm_phone := public.normalize_phone(v_phone);
  perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);

  -- Safe identity resolution matching booking rules (no auto-merge on ambiguity)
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
      v_patient_id := v_match.id;
    else
      insert into public.patient_records (full_name, phone, email)
      values (v_full_name, v_phone, v_email)
      returning id into v_patient_id;
      insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
      values (v_patient_id, v_match.id, 'pending')
      on conflict do nothing;
    end if;
  else
    insert into public.patient_records (full_name, phone, email)
    values (v_full_name, v_phone, v_email)
    returning id into v_patient_id;
    for v_cand in
      select id from public.patient_records
       where public.normalize_phone(phone) = v_norm_phone
         and id != v_patient_id
    loop
      insert into public.patient_candidate_reviews (patient_record_id, candidate_patient_record_id, status)
      values (v_patient_id, v_cand.id, 'pending')
      on conflict do nothing;
    end loop;
  end if;

  insert into public.waitlist_requests (
    patient_record_id, doctor_slug, services, preferred_date_start,
    preferred_date_end, preferred_time_of_day, notes, status, created_by
  ) values (
    v_patient_id, p_doctor, p_services, p_preferred_date_start,
    p_preferred_date_end, v_time_pref, coalesce(p_notes, ''), 'waiting', auth.uid()
  ) returning id into v_waitlist_id;

  return jsonb_build_object('ok', true, 'id', v_waitlist_id);
end;
$$;
revoke execute on function public.submit_waitlist_request(text, text[], text, text, text, date, date, text, text) from public;
grant execute on function public.submit_waitlist_request(text, text[], text, text, text, date, date, text, text) to anon, authenticated;

create or replace function public.staff_create_waitlist_request(
  p_patient_record_id uuid,
  p_doctor text,
  p_services text[],
  p_preferred_date_start date default null,
  p_preferred_date_end date default null,
  p_preferred_time_of_day text default 'any',
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_waitlist_id uuid;
  v_validation jsonb;
  v_time_pref text;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if not exists (select 1 from public.patient_records where id = p_patient_record_id) then
    return jsonb_build_object('ok', false, 'code', 'patient_not_found');
  end if;
  if not exists (select 1 from public.doctors where slug = p_doctor and is_active) then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  v_validation := public.validate_doctor_services(p_doctor, p_services);
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;

  v_time_pref := lower(btrim(coalesce(p_preferred_time_of_day, 'any')));
  if v_time_pref not in ('any', 'morning', 'afternoon', 'evening') then
    v_time_pref := 'any';
  end if;
  if p_preferred_date_start is not null and p_preferred_date_end is not null and p_preferred_date_start > p_preferred_date_end then
    return jsonb_build_object('ok', false, 'code', 'invalid_dates');
  end if;

  insert into public.waitlist_requests (
    patient_record_id, doctor_slug, services, preferred_date_start,
    preferred_date_end, preferred_time_of_day, notes, status, created_by
  ) values (
    p_patient_record_id, p_doctor, p_services, p_preferred_date_start,
    p_preferred_date_end, v_time_pref, coalesce(p_notes, ''), 'waiting', auth.uid()
  ) returning id into v_waitlist_id;

  return jsonb_build_object('ok', true, 'id', v_waitlist_id);
end;
$$;
revoke execute on function public.staff_create_waitlist_request(uuid, text, text[], date, date, text, text) from public, anon;
grant execute on function public.staff_create_waitlist_request(uuid, text, text[], date, date, text, text) to authenticated;

create or replace function public.staff_update_waitlist_status(
  p_waitlist_id uuid,
  p_status text,
  p_offered_slot timestamptz default null,
  p_contact_channel text default 'phone',
  p_contact_summary text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_req record;
  v_channel text;
  v_summary text;
  v_slot_label text;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_status not in ('waiting', 'offered', 'booked', 'withdrawn', 'expired') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  select * into v_req from public.waitlist_requests where id = p_waitlist_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if p_status = 'offered' then
    if p_offered_slot is null then
      return jsonb_build_object('ok', false, 'code', 'missing_offered_slot');
    end if;
    v_channel := lower(btrim(coalesce(p_contact_channel, 'phone')));
    if v_channel not in ('phone', 'email', 'whatsapp', 'in_person', 'sms', 'other') then
      v_channel := 'phone';
    end if;

    v_slot_label := to_char(p_offered_slot at time zone 'Africa/Cairo', 'YYYY-MM-DD HH12:MI AM');
    v_summary := coalesce(
      nullif(btrim(coalesce(p_contact_summary, '')), ''),
      'Offered opening for ' || v_req.doctor_slug || ' at ' || v_slot_label
    );

    update public.waitlist_requests
       set status = 'offered',
           offered_slot = p_offered_slot,
           offered_at = now(),
           offered_by = auth.uid(),
           updated_at = now()
     where id = p_waitlist_id;

    -- Record the manual contact in the Patient CRM log (issue #51)
    insert into public.patient_contact_logs (
      patient_record_id, contact_time, channel, direction, summary, staff_id
    ) values (
      v_req.patient_record_id, now(), v_channel, 'outbound', v_summary, auth.uid()
    );
  else
    update public.waitlist_requests
       set status = p_status,
           updated_at = now()
     where id = p_waitlist_id;
  end if;

  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.staff_update_waitlist_status(uuid, text, timestamptz, text, text) from public, anon;
grant execute on function public.staff_update_waitlist_status(uuid, text, timestamptz, text, text) to authenticated;

-- Staff read requests through a bounded, filtered RPC only. The backing table
-- has no client grants, so pagination and role checks cannot be bypassed.
create or replace function public.staff_list_waitlist_requests(
  p_status text default null,
  p_doctor text default null,
  p_service text default null,
  p_query text default null,
  p_limit integer default 20,
  p_offset integer default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_rows jsonb;
  v_total bigint;
  v_query text := nullif(btrim(coalesce(p_query, '')), '');
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_status is not null and p_status not in ('waiting', 'offered', 'booked', 'withdrawn', 'expired') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  select count(*) into v_total
    from public.waitlist_requests w
    join public.patient_records p on p.id = w.patient_record_id
   where (p_status is null or w.status = p_status)
     and (p_doctor is null or w.doctor_slug = p_doctor)
     and (p_service is null or p_service = any(w.services))
     and (v_query is null or p.patient_code ilike '%' || v_query || '%'
          or p.full_name ilike '%' || v_query || '%'
          or p.phone ilike '%' || v_query || '%'
          or w.id::text ilike '%' || v_query || '%');

  select coalesce(jsonb_agg(row_json order by created_at desc), '[]'::jsonb)
    into v_rows
    from (
      select w.created_at, jsonb_build_object(
        'id', w.id,
        'patient_record_id', p.id,
        'patient_code', p.patient_code,
        'patient_name', p.full_name,
        'phone', p.phone,
        'email', p.email,
        'doctor_slug', w.doctor_slug,
        'doctor_name_ar', d.name_ar,
        'doctor_name_en', d.name_en,
        'services', w.services,
        'service_names_ar', coalesce((select jsonb_agg(s.name_ar order by i.position) from unnest(w.services) with ordinality i(slug, position) left join public.services s on s.slug = i.slug), '[]'::jsonb),
        'service_names_en', coalesce((select jsonb_agg(s.name_en order by i.position) from unnest(w.services) with ordinality i(slug, position) left join public.services s on s.slug = i.slug), '[]'::jsonb),
        'preferred_date_start', w.preferred_date_start,
        'preferred_date_end', w.preferred_date_end,
        'preferred_time_of_day', w.preferred_time_of_day,
        'notes', w.notes,
        'status', w.status,
        'offered_slot', w.offered_slot,
        'offered_at', w.offered_at,
        'created_at', w.created_at,
        'updated_at', w.updated_at
      ) as row_json
        from public.waitlist_requests w
        join public.patient_records p on p.id = w.patient_record_id
        join public.doctors d on d.slug = w.doctor_slug
       where (p_status is null or w.status = p_status)
         and (p_doctor is null or w.doctor_slug = p_doctor)
         and (p_service is null or p_service = any(w.services))
         and (v_query is null or p.patient_code ilike '%' || v_query || '%'
              or p.full_name ilike '%' || v_query || '%'
              or p.phone ilike '%' || v_query || '%'
              or w.id::text ilike '%' || v_query || '%')
       order by w.created_at desc
       limit greatest(1, least(coalesce(p_limit, 20), 100))
       offset greatest(coalesce(p_offset, 0), 0)
    ) page_rows;

  return jsonb_build_object('ok', true, 'rows', v_rows, 'total', v_total);
end;
$$;
revoke execute on function public.staff_list_waitlist_requests(text, text, text, text, integer, integer) from public, anon;
grant execute on function public.staff_list_waitlist_requests(text, text, text, text, integer, integer) to authenticated;

-- Offering an opening must correspond to an actual currently available slot
-- for the request's doctor and complete service bundle.
create or replace function public.staff_update_waitlist_status(
  p_waitlist_id uuid,
  p_status text,
  p_offered_slot timestamptz default null,
  p_contact_channel text default 'phone',
  p_contact_summary text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_req record;
  v_channel text;
  v_summary text;
  v_slot_label text;
  v_slots jsonb;
  v_local_time time;
begin
  if not public.is_staff() then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
  if p_status not in ('offered', 'withdrawn', 'expired', 'waiting') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;
  select * into v_req from public.waitlist_requests where id = p_waitlist_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_req.status in ('booked', 'withdrawn', 'expired') then
    return jsonb_build_object('ok', false, 'code', 'terminal_status');
  end if;

  if p_status = 'offered' then
    if p_offered_slot is null then return jsonb_build_object('ok', false, 'code', 'missing_offered_slot'); end if;
    if (p_offered_slot at time zone 'Africa/Cairo')::date < (now() at time zone 'Africa/Cairo')::date
       or (v_req.preferred_date_start is not null and (p_offered_slot at time zone 'Africa/Cairo')::date < v_req.preferred_date_start)
       or (v_req.preferred_date_end is not null and (p_offered_slot at time zone 'Africa/Cairo')::date > v_req.preferred_date_end) then
      return jsonb_build_object('ok', false, 'code', 'outside_preference');
    end if;
    v_local_time := (p_offered_slot at time zone 'Africa/Cairo')::time;
    if (v_req.preferred_time_of_day = 'morning' and v_local_time >= time '12:00')
       or (v_req.preferred_time_of_day = 'afternoon' and (v_local_time < time '12:00' or v_local_time >= time '17:00'))
       or (v_req.preferred_time_of_day = 'evening' and v_local_time < time '17:00') then
      return jsonb_build_object('ok', false, 'code', 'outside_preference');
    end if;
    v_slots := public.staff_available_slots(v_req.doctor_slug, v_req.services, (p_offered_slot at time zone 'Africa/Cairo')::date, null);
    if not coalesce((v_slots ->> 'ok')::boolean, false) or not exists (
      select 1 from jsonb_array_elements(coalesce(v_slots -> 'slots', '[]'::jsonb)) slot
       where (slot ->> 'start')::timestamptz = p_offered_slot
    ) then
      return jsonb_build_object('ok', false, 'code', 'slot_unavailable');
    end if;
    v_channel := lower(btrim(coalesce(p_contact_channel, 'phone')));
    if v_channel not in ('phone', 'email', 'whatsapp', 'in_person', 'sms', 'other') then v_channel := 'phone'; end if;
    v_slot_label := to_char(p_offered_slot at time zone 'Africa/Cairo', 'YYYY-MM-DD HH12:MI AM');
    v_summary := coalesce(nullif(btrim(coalesce(p_contact_summary, '')), ''), 'Offered opening for ' || v_req.doctor_slug || ' at ' || v_slot_label);
    update public.waitlist_requests set status = 'offered', offered_slot = p_offered_slot, offered_at = now(), offered_by = auth.uid(), updated_at = now() where id = p_waitlist_id;
    insert into public.patient_contact_logs (patient_record_id, contact_time, channel, direction, summary, staff_id)
    values (v_req.patient_record_id, now(), v_channel, 'outbound', v_summary, auth.uid());
  else
    update public.waitlist_requests set status = p_status, updated_at = now() where id = p_waitlist_id;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.staff_update_waitlist_status(uuid, text, timestamptz, text, text) from public, anon;
grant execute on function public.staff_update_waitlist_status(uuid, text, timestamptz, text, text) to authenticated;

create or replace function public.staff_confirm_waitlist_booking(p_waitlist_id uuid, p_booking_reference text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_req record;
  v_appointment record;
begin
  if not public.is_staff() then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
  select * into v_req from public.waitlist_requests where id = p_waitlist_id for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if v_req.status <> 'offered' or v_req.offered_slot is null then
    return jsonb_build_object('ok', false, 'code', 'not_offered');
  end if;
  select id, patient_record_id, doctor, status, starts_at, booking_reference into v_appointment
    from public.appointments
   where upper(booking_reference) = upper(btrim(coalesce(p_booking_reference, '')))
   limit 1;
  if not found or v_appointment.status <> 'confirmed'
     or v_appointment.patient_record_id <> v_req.patient_record_id
     or v_appointment.doctor <> v_req.doctor_slug
     or v_appointment.starts_at <> v_req.offered_slot then
    return jsonb_build_object('ok', false, 'code', 'booking_mismatch');
  end if;
  if (select count(*) from public.appointment_services where appointment_id = v_appointment.id) <> cardinality(v_req.services)
     or exists (select 1 from unnest(v_req.services) expected where not exists (
    select 1 from public.appointment_services actual where actual.appointment_id = v_appointment.id and actual.service = expected
  )) then
    return jsonb_build_object('ok', false, 'code', 'service_mismatch');
  end if;
  update public.waitlist_requests set status = 'booked', updated_at = now() where id = p_waitlist_id;
  return jsonb_build_object('ok', true);
end;
$$;
revoke execute on function public.staff_confirm_waitlist_booking(uuid, text) from public, anon;
grant execute on function public.staff_confirm_waitlist_booking(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 9. RPC: Admin Clinic Analytics & Ledger Reports (issue #52)
-- ---------------------------------------------------------------------------
create or replace function public.admin_clinic_analytics(
  p_from_date date,
  p_to_date date,
  p_doctor text default null,
  p_service text default null,
  p_status text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_total_appts int;
  v_unique_patients int;
  v_status_breakdown jsonb;
  v_doctor_visits jsonb;
  v_service_volumes jsonb;
  v_total_revenue numeric(12, 2);
  v_total_expenses numeric(12, 2);
  v_net_summary numeric(12, 2);
  v_daily_ledger jsonb;
  v_monthly_ledger jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_from_date is null or p_to_date is null or p_from_date > p_to_date then
    return jsonb_build_object('ok', false, 'code', 'invalid_date_range');
  end if;

  -- 1. Appointment summaries
  select
    count(*),
    count(distinct coalesce(patient_record_id::text, phone)),
    jsonb_build_object(
      'confirmed', count(*) filter (where status = 'confirmed'),
      'completed', count(*) filter (where status = 'completed'),
      'cancelled', count(*) filter (where status = 'cancelled'),
      'pending', count(*) filter (where status = 'pending')
    )
    into v_total_appts, v_unique_patients, v_status_breakdown
    from public.appointments a
   where a.appointment_date between p_from_date and p_to_date
     and (p_doctor is null or a.doctor = p_doctor)
     and (p_status is null or a.status = p_status)
     and (
       p_service is null
       or exists (
         select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = p_service
       )
       or (
         not exists (select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id)
         and a.service = p_service
       )
     );

  -- 2. Completed visits per doctor
  select coalesce(jsonb_agg(doc_json order by (doc_json ->> 'completed_count')::int desc, doc_json ->> 'doctor_slug'), '[]'::jsonb)
    into v_doctor_visits
    from (
      select jsonb_build_object(
        'doctor_slug', d.slug,
        'doctor_name_ar', d.name_ar,
        'doctor_name_en', d.name_en,
        'completed_count', count(a.id)
      ) as doc_json
      from public.doctors d
      left join public.appointments a
        on a.doctor = d.slug
       and a.status = 'completed'
       and a.appointment_date between p_from_date and p_to_date
       and (p_doctor is null or a.doctor = p_doctor)
       and (
         p_service is null
         or exists (
           select 1 from public.appointment_services aps
            where aps.appointment_id = a.id and aps.service = p_service
         )
         or (
           not exists (select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id)
           and a.service = p_service
         )
       )
      where (p_doctor is null or d.slug = p_doctor)
      group by d.slug, d.name_ar, d.name_en
    ) doc_sub;

  -- 3. Requested service volumes from stored service items
  select coalesce(jsonb_agg(svc_json order by (svc_json ->> 'volume')::int desc, svc_json ->> 'service_slug'), '[]'::jsonb)
    into v_service_volumes
    from (
      select jsonb_build_object(
        'service_slug', s.slug,
        'service_name_ar', s.name_ar,
        'service_name_en', s.name_en,
        'volume', count(item.appointment_id)
      ) as svc_json
      from public.services s
      left join (
        -- Combine items from appointment_services and fallback to appointments.service
        select aps.appointment_id, aps.service as service_slug
          from public.appointment_services aps
          join public.appointments a on a.id = aps.appointment_id
         where a.appointment_date between p_from_date and p_to_date
           and (p_doctor is null or a.doctor = p_doctor)
           and (p_status is null or a.status = p_status)
        union all
        select a.id as appointment_id, a.service as service_slug
          from public.appointments a
         where a.appointment_date between p_from_date and p_to_date
           and (p_doctor is null or a.doctor = p_doctor)
           and (p_status is null or a.status = p_status)
           and not exists (
             select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id
           )
      ) item on item.service_slug = s.slug
      where (p_service is null or s.slug = p_service)
      group by s.slug, s.name_ar, s.name_en
    ) svc_sub;

  -- 4. Financial ledger summaries (strictly from audited clinic_finance_entries, never inferred)
  select
    coalesce(sum(amount) filter (where kind = 'revenue'), 0),
    coalesce(sum(amount) filter (where kind = 'expense'), 0)
    into v_total_revenue, v_total_expenses
    from public.clinic_finance_entries
   where entry_date between p_from_date and p_to_date;

  v_net_summary := v_total_revenue - v_total_expenses;

  -- Daily breakdown
  select coalesce(jsonb_agg(day_json order by day_json ->> 'date'), '[]'::jsonb)
    into v_daily_ledger
    from (
      select jsonb_build_object(
        'date', entry_date,
        'revenue', coalesce(sum(amount) filter (where kind = 'revenue'), 0),
        'expenses', coalesce(sum(amount) filter (where kind = 'expense'), 0),
        'net', coalesce(sum(amount) filter (where kind = 'revenue'), 0) - coalesce(sum(amount) filter (where kind = 'expense'), 0)
      ) as day_json
      from public.clinic_finance_entries
      where entry_date between p_from_date and p_to_date
      group by entry_date
    ) day_sub;

  -- Monthly breakdown
  select coalesce(jsonb_agg(mon_json order by mon_json ->> 'month'), '[]'::jsonb)
    into v_monthly_ledger
    from (
      select jsonb_build_object(
        'month', to_char(entry_date, 'YYYY-MM'),
        'revenue', coalesce(sum(amount) filter (where kind = 'revenue'), 0),
        'expenses', coalesce(sum(amount) filter (where kind = 'expense'), 0),
        'net', coalesce(sum(amount) filter (where kind = 'revenue'), 0) - coalesce(sum(amount) filter (where kind = 'expense'), 0)
      ) as mon_json
      from public.clinic_finance_entries
      where entry_date between p_from_date and p_to_date
      group by to_char(entry_date, 'YYYY-MM')
    ) mon_sub;

  return jsonb_build_object(
    'ok', true,
    'date_range', jsonb_build_object('from', p_from_date, 'to', p_to_date),
    'currency', 'EGP',
    'filters', jsonb_build_object(
      'doctor', p_doctor,
      'service', p_service,
      'status', p_status
    ),
    'summary', jsonb_build_object(
      'total_appointments', v_total_appts,
      'unique_patients', v_unique_patients,
      'status_breakdown', v_status_breakdown
    ),
    'completed_visits_per_doctor', v_doctor_visits,
    'service_volumes', v_service_volumes,
    'finance', jsonb_build_object(
      'currency', 'EGP',
      'total_revenue', v_total_revenue,
      'total_expenses', v_total_expenses,
      'net_income', v_net_summary,
      'daily_ledger', v_daily_ledger,
      'monthly_ledger', v_monthly_ledger,
      'filter_note', 'Finance metrics follow the date range only; doctor, service, and appointment status filters apply to appointment metrics.'
    )
  );
end;
$$;
revoke execute on function public.admin_clinic_analytics(date, date, text, text, text) from public, anon, authenticated;
grant execute on function public.admin_clinic_analytics(date, date, text, text, text) to authenticated;
