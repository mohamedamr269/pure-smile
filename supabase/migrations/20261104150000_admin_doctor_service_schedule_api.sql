-- Administrator doctor, service & schedule API (issue #69).
--
-- The admin Edge Function (`supabase/functions/admin-clinic-api`) forwards the
-- caller's Supabase access token to PostgREST with the anon key; every RPC
-- below re-verifies the staff identity ITSELF on every call (active staff,
-- administrator role), so patient tokens, receptionist tokens, anonymous
-- callers and inactive staff are denied even when they hit these RPCs
-- directly. The dedicated administrator-audience credential from issue #63
-- (ADR-0007) is checked in the handler on top; it is never a substitute for
-- this server-side role check.
--
-- Supported operations (each one is a single transaction; nothing is applied
-- partially):
--   * admin_list_doctors / admin_create_doctor / admin_update_doctor
--   * admin_list_services / admin_create_service / admin_update_service
--     (duration + buffer re-validated on every write: null stays unbookable,
--     positive durations, non-negative buffers; the booking validators keep
--     the final word).
--   * admin_list_doctor_services / admin_add_doctor_service
--     / admin_delete_doctor_service — the eligibility pairs that decide what
--     a doctor may offer, and therefore what availability exists.
--   * admin_list_weekly_hours / admin_add_weekly_hours
--     / admin_delete_weekly_hours — recurring weekly doctor availability.
--   * admin_list_schedule_exceptions / admin_set_schedule_exception
--     / admin_delete_schedule_exception — date-specific leave, closures and
--     adjusted-hour exceptions.
--
-- Every mutation writes to the append-only clinic_admin_audit table with the
-- acting administrator plus before/after values, and schedule rows remain the
-- exact inputs of the existing public available_slots computation — no
-- parallel availability truth is introduced here.
--
-- No secrets (access tokens, audience credential, service-role key) are
-- stored, returned, or logged anywhere.

-- ---------------------------------------------------------------------------
-- Append-only audit trail for administrative catalog/schedule changes.
-- Same doctrine as clinic_settings_audit (issue #68): the API seam has no
-- INSERT/UPDATE/DELETE grant for anon or authenticated; only the SECURITY
-- DEFINER RPCs below write to it.
-- ---------------------------------------------------------------------------
create table if not exists public.clinic_admin_audit (
  id uuid primary key default gen_random_uuid(),
  action text not null check (action in (
    'doctor.create', 'doctor.update',
    'service.create', 'service.update',
    'doctor_service.create', 'doctor_service.delete',
    'weekly_hours.create', 'weekly_hours.delete',
    'schedule_exception.set', 'schedule_exception.delete'
  )),
  entity_type text not null check (entity_type in
    ('doctor', 'service', 'doctor_service', 'weekly_hours', 'schedule_exception')),
  entity_id text not null,
  actor_user_id uuid references auth.users (id) on delete set null,
  -- Ordered list of {field, before, after} for the fields that moved.
  -- Public row values only; never tokens or credentials.
  changes jsonb not null check (jsonb_typeof(changes) = 'array'),
  created_at timestamptz not null default now()
);

create index if not exists clinic_admin_audit_created_idx
  on public.clinic_admin_audit (created_at desc);

alter table public.clinic_admin_audit enable row level security;
revoke all on table public.clinic_admin_audit from anon, authenticated;
grant select on public.clinic_admin_audit to authenticated;

drop policy if exists "Administrators can read clinic admin audit"
  on public.clinic_admin_audit;
create policy "Administrators can read clinic admin audit"
  on public.clinic_admin_audit for select
  to authenticated
  using (public.is_clinic_administrator());

-- ---------------------------------------------------------------------------
-- Internal helpers (shared by the RPCs so their allowlists cannot drift apart
-- from their responses). Internal seam: revoked from the API roles.
-- ---------------------------------------------------------------------------

-- {field, before, after} list for exactly the given fields that moved between
-- the before and after row snapshots. A null p_before means "create": every
-- set after value is reported with a null before.
create or replace function public.admin_field_changes(
  p_before jsonb,
  p_after jsonb,
  p_fields text[]
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return coalesce(jsonb_agg(
    jsonb_build_object('field', f, 'before', p_before -> f, 'after', p_after -> f)
    order by f), '[]'::jsonb)
    from unnest(p_fields) f
   where (p_before -> f) is distinct from (p_after -> f);
end;
$$;

-- Strict 'HH:MM' local time shape (no seconds, no offsets). Schedule writes
-- keep the exact semantics the existing availability rule has always used:
-- starts are snapped UP to the next 15-minute grid inside available_slots and
-- windows only need ends > starts, so nothing stricter is imposed here.
create or replace function public.admin_is_local_time(p_text text)
returns boolean
language plpgsql
immutable
as $$
begin
  return p_text ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$';
end;
$$;

-- Allowlisted doctor projection (exactly what the API may return).
create or replace function public.admin_doctor_row(p_slug text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'slug', d.slug,
    'name_ar', d.name_ar,
    'name_en', d.name_en,
    'specialty_ar', d.specialty_ar,
    'specialty_en', d.specialty_en,
    'bio_ar', d.bio_ar,
    'bio_en', d.bio_en,
    'years_experience', d.years_experience,
    'image_url', d.image_url,
    'is_active', d.is_active
  )
    from public.doctors d
   where d.slug = p_slug;
$$;

-- Allowlisted service projection.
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
    'pain_level', s.pain_level,
    'icon', s.icon,
    'image_url', s.image_url,
    'is_active', s.is_active
  )
    from public.services s
   where s.slug = p_slug;
$$;

-- Allowlisted weekly-hours rows for one doctor.
create or replace function public.admin_weekly_hours_snapshot(p_doctor text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', w.id,
      'weekday', w.weekday,
      'starts_at_local', w.starts_at_local,
      'ends_at_local', w.ends_at_local
    ) order by w.weekday, w.starts_at_local, w.ends_at_local), '[]'::jsonb)
    from public.doctor_weekly_hours w
   where w.doctor_slug = p_doctor;
$$;

-- Allowlisted schedule-exception row for one doctor on one date (or null).
create or replace function public.admin_schedule_exception_row(
  p_doctor text,
  p_date date
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', e.id,
    'exception_date', e.exception_date,
    'kind', e.kind,
    'starts_at_local', e.starts_at_local,
    'ends_at_local', e.ends_at_local,
    'reason_ar', e.reason_ar,
    'reason_en', e.reason_en
  )
    from public.schedule_exceptions e
   where e.doctor_slug = p_doctor
     and e.exception_date = p_date;
$$;

-- Schedule-exception projection list for one doctor (bounded, newest first).
create or replace function public.admin_schedule_exceptions_snapshot(
  p_doctor text
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id', e.id,
             'exception_date', e.exception_date,
             'kind', e.kind,
             'starts_at_local', e.starts_at_local,
             'ends_at_local', e.ends_at_local,
             'reason_ar', e.reason_ar,
             'reason_en', e.reason_en
           ) order by e.exception_date desc),
         '[]'::jsonb)
    from (
      select *
        from public.schedule_exceptions e
       where e.doctor_slug = p_doctor
       order by e.exception_date desc
       limit 400
    ) e;
$$;

-- Admin catalog/schedule audit writer (internal; never stores secrets).
create or replace function public.admin_record_changes(
  p_action text,
  p_entity text,
  p_entity_id text,
  p_changes jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.clinic_admin_audit (actor_user_id, action, entity_type, entity_id, changes)
    values (auth.uid(), p_action, p_entity, p_entity_id, p_changes);
$$;

revoke execute on function public.admin_field_changes(jsonb, jsonb, text[]) from public, anon, authenticated;
revoke execute on function public.admin_is_local_time(text) from public, anon, authenticated;
revoke execute on function public.admin_doctor_row(text) from public, anon, authenticated;
revoke execute on function public.admin_service_row(text) from public, anon, authenticated;
revoke execute on function public.admin_weekly_hours_snapshot(text) from public, anon, authenticated;
revoke execute on function public.admin_schedule_exception_row(text, date) from public, anon, authenticated;
revoke execute on function public.admin_schedule_exceptions_snapshot(text) from public, anon, authenticated;
revoke execute on function public.admin_record_changes(text, text, text, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Doctors
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_doctors()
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

  return jsonb_build_object('ok', true, 'code', null, 'doctors',
    (select coalesce(jsonb_agg(x.row order by x.row ->> 'slug'), '[]'::jsonb)
       from (
         select public.admin_doctor_row(d.slug) as row
           from public.doctors d
       ) x));
end;
$$;

revoke execute on function public.admin_list_doctors() from public, anon;
grant execute on function public.admin_list_doctors() to authenticated;

-- Shared doctor field validation. Returns {'ok', code, patch} where patch is
-- the complete normalized patch (trimmed strings, integer numbers, explicit
-- nulls where nullable) on success. Unknown keys and out-of-bounds values are
-- refused, never partially applied.
create or replace function public.admin_validate_doctor_patch(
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
      'slug', 'name_ar', 'name_en', 'specialty_ar', 'specialty_en',
      'bio_ar', 'bio_en', 'years_experience', 'image_url', 'is_active']
    else array[
      'name_ar', 'name_en', 'specialty_ar', 'specialty_en',
      'bio_ar', 'bio_en', 'years_experience', 'image_url', 'is_active']
  end;
  -- Create requires the identity + display names; a patch only carries the
  -- fields it moves (the caller refuses empty patches).
  v_required text[] := case when p_allow_slug then array[
      'slug', 'name_ar', 'name_en', 'specialty_ar', 'specialty_en']
    else array[]::text[]
  end;
  v_unknown text;
  v_key text;
  v_value jsonb;
  v_text text;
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

  foreach v_key in array v_required loop
    if not coalesce(p_patch ? v_key, false) then
      return jsonb_build_object('ok', false, 'code', 'invalid_' || v_key);
    end if;
  end loop;

  -- slug: lowercase kebab-case only, never changed after creation.
  if p_allow_slug then
    v_text := btrim(p_patch ->> 'slug');
    if v_text is null or length(v_text) not between 1 and 120
       or v_text !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
      return jsonb_build_object('ok', false, 'code', 'invalid_slug');
    end if;
    v_norm := jsonb_set(v_norm, array['slug'], to_jsonb(v_text));
  end if;

  foreach v_key in array array['name_ar', 'name_en'] loop
    if p_patch ? v_key then
      v_text := btrim(p_patch ->> v_key);
      if v_text is null or length(v_text) not between 1 and 200 then
        return jsonb_build_object('ok', false, 'code', 'invalid_' || v_key);
      end if;
      v_norm := jsonb_set(v_norm, array[v_key], to_jsonb(v_text));
    end if;
  end loop;

  foreach v_key in array array['specialty_ar', 'specialty_en'] loop
    if p_patch ? v_key then
      v_text := btrim(p_patch ->> v_key);
      if v_text is null or length(v_text) not between 1 and 500 then
        return jsonb_build_object('ok', false, 'code', 'invalid_' || v_key);
      end if;
      v_norm := jsonb_set(v_norm, array[v_key], to_jsonb(v_text));
    end if;
  end loop;

  foreach v_key in array array['bio_ar', 'bio_en'] loop
    if p_patch ? v_key then
      v_text := btrim(p_patch ->> v_key);
      if v_text is null or length(v_text) > 1000 then
        return jsonb_build_object('ok', false, 'code', 'invalid_' || v_key);
      end if;
      v_norm := jsonb_set(v_norm, array[v_key], to_jsonb(coalesce(v_text, '')));
    end if;
  end loop;

  -- years_experience: whole number 0..80, or explicit null.
  if p_patch ? 'years_experience' then
    v_value := p_patch -> 'years_experience';
    if v_value = 'null'::jsonb then
      v_norm := jsonb_set(v_norm, array['years_experience'], 'null'::jsonb);
    else
      v_text := case when jsonb_typeof(v_value) = 'number' then v_value #>> '{}' end;
      if v_text is null or v_text !~ '^-?[0-9]+$'
         or v_text::int not between 0 and 80 then
        return jsonb_build_object('ok', false, 'code', 'invalid_years_experience');
      end if;
      v_norm := jsonb_set(v_norm, array['years_experience'], to_jsonb(v_text::int));
    end if;
  end if;

  -- image_url: absolute http(s) URL within 500 chars, or explicit null.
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

revoke execute on function public.admin_validate_doctor_patch(jsonb, boolean)
  from public, anon, authenticated;

-- Doctor create (administrator only): validation + insert + audit + allowlisted
-- snapshot, all in one transaction.
create or replace function public.admin_create_doctor(p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array[
    'slug', 'name_ar', 'name_en', 'specialty_ar', 'specialty_en',
    'bio_ar', 'bio_en', 'years_experience', 'image_url', 'is_active'];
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

  v_verdict := public.admin_validate_doctor_patch(p_patch, true);
  if not coalesce((v_verdict ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_verdict ->> 'code');
  end if;
  v_norm := v_verdict -> 'patch';

  begin
    insert into public.doctors (slug, name_ar, name_en, specialty_ar, specialty_en,
        bio_ar, bio_en, years_experience, image_url, is_active)
      values (
        v_norm ->> 'slug',
        coalesce(v_norm ->> 'name_ar', ''),
        coalesce(v_norm ->> 'name_en', ''),
        coalesce(v_norm ->> 'specialty_ar', ''),
        coalesce(v_norm ->> 'specialty_en', ''),
        coalesce(v_norm ->> 'bio_ar', ''),
        coalesce(v_norm ->> 'bio_en', ''),
        (v_norm ->> 'years_experience')::smallint,
        v_norm ->> 'image_url',
        coalesce((v_norm ->> 'is_active')::boolean, true));
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'duplicate');
  end;

  v_after := public.admin_doctor_row(v_norm ->> 'slug');
  perform public.admin_record_changes(
    'doctor.create', 'doctor', v_norm ->> 'slug',
    public.admin_field_changes(null::jsonb, v_after, v_allowed));

  return jsonb_build_object('ok', true, 'code', null, 'doctor', v_after,
    'changes', public.admin_field_changes(null::jsonb, v_after, v_allowed));
end;
$$;

revoke execute on function public.admin_create_doctor(jsonb) from public, anon;
grant execute on function public.admin_create_doctor(jsonb) to authenticated;

-- Doctor update (administrator only). The path slug is authoritative; a
-- slug in the patch is refused by the allowlist (the identity can never move).
create or replace function public.admin_update_doctor(
  p_doctor text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array[
    'name_ar', 'name_en', 'specialty_ar', 'specialty_en',
    'bio_ar', 'bio_en', 'years_experience', 'image_url', 'is_active'];
  v_verdict jsonb;
  v_norm jsonb;
  v_before jsonb;
  v_after jsonb;
  v_changes jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;

  if p_patch is null or jsonb_typeof(p_patch) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_body');
  end if;
  if not exists (select 1 from jsonb_object_keys(p_patch)) then
    return jsonb_build_object('ok', false, 'code', 'empty_update');
  end if;

  -- The validator refuses 'slug' on update (it is outside the allowlist).
  v_verdict := public.admin_validate_doctor_patch(p_patch, false);
  if not coalesce((v_verdict ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_verdict ->> 'code');
  end if;
  v_norm := v_verdict -> 'patch';

  select public.admin_doctor_row(p_doctor) into v_before
    from public.doctors d
   where d.slug = p_doctor
   for update;
  if v_before is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  v_after := v_before || v_norm;
  v_changes := public.admin_field_changes(v_before, v_after, v_allowed);

  if jsonb_array_length(v_changes) > 0 then
    begin
      update public.doctors
         set name_ar = v_after ->> 'name_ar',
             name_en = v_after ->> 'name_en',
             specialty_ar = v_after ->> 'specialty_ar',
             specialty_en = v_after ->> 'specialty_en',
             bio_ar = coalesce(v_after ->> 'bio_ar', ''),
             bio_en = coalesce(v_after ->> 'bio_en', ''),
             years_experience = (v_after ->> 'years_experience')::smallint,
             image_url = v_after ->> 'image_url',
             is_active = (v_after ->> 'is_active')::boolean
       where slug = p_doctor;
    exception when others then
      return jsonb_build_object('ok', false, 'code', 'invalid_update');
    end;

    perform public.admin_record_changes(
      'doctor.update', 'doctor', p_doctor, v_changes);
  end if;

  return jsonb_build_object('ok', true, 'code', null,
    'doctor', public.admin_doctor_row(p_doctor), 'changes', v_changes);
end;
$$;

revoke execute on function public.admin_update_doctor(text, jsonb) from public, anon;
grant execute on function public.admin_update_doctor(text, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Services
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_services()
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

  return jsonb_build_object('ok', true, 'code', null, 'services',
    (select coalesce(jsonb_agg(x.row order by x.row ->> 'slug'), '[]'::jsonb)
       from (
         select public.admin_service_row(s.slug) as row
           from public.services s
       ) x));
end;
$$;

revoke execute on function public.admin_list_services() from public, anon;
grant execute on function public.admin_list_services() to authenticated;

-- Shared service field validation: same verdict shape as the doctor validator.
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
      'duration_minutes', 'buffer_minutes', 'pain_level', 'icon', 'image_url',
      'is_active']
    else array[
      'name_ar', 'name_en', 'description_ar', 'description_en',
      'duration_minutes', 'buffer_minutes', 'pain_level', 'icon', 'image_url',
      'is_active']
  end;
  v_required text[] := case when p_allow_slug then array[
      'slug', 'name_ar', 'name_en']
    else array[]::text[]
  end;
  v_unknown text;
  v_key text;
  v_value jsonb;
  v_text text;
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

-- Service create (administrator only).
create or replace function public.admin_create_service(p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array[
    'slug', 'name_ar', 'name_en', 'description_ar', 'description_en',
    'duration_minutes', 'buffer_minutes', 'pain_level', 'icon', 'image_url',
    'is_active'];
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
        description_en, duration_minutes, buffer_minutes, pain_level, icon,
        image_url, is_active)
      values (
        v_norm ->> 'slug',
        coalesce(v_norm ->> 'name_ar', ''),
        coalesce(v_norm ->> 'name_en', ''),
        coalesce(v_norm ->> 'description_ar', ''),
        coalesce(v_norm ->> 'description_en', ''),
        (v_norm ->> 'duration_minutes')::int,
        (v_norm ->> 'buffer_minutes')::int,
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

-- Service update (administrator only): duration/buffer re-validated every
-- write, before the row moves.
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
    'duration_minutes', 'buffer_minutes', 'pain_level', 'icon', 'image_url',
    'is_active'];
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
-- Doctor-service eligibility (what each doctor may offer)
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
          'service_is_active', s2.is_active
        ) order by ds.service_slug), '[]'::jsonb)
       from public.doctor_services ds
       join public.services s2 on s2.slug = ds.service_slug
      where ds.doctor_slug = p_doctor));
end;
$$;

revoke execute on function public.admin_list_doctor_services(text) from public, anon;
grant execute on function public.admin_list_doctor_services(text) to authenticated;

-- Add one eligibility pair. Both rows must exist (any active state — the
-- administrator schedules in the order they like); a duplicate pair is 409.
create or replace function public.admin_add_doctor_service(
  p_doctor text,
  p_service text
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

  perform 1 from public.doctors where slug = p_doctor for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  perform 1 from public.services where slug = p_service for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  begin
    insert into public.doctor_services (doctor_slug, service_slug)
      values (p_doctor, p_service)
      on conflict do nothing;
    v_added := found;
  end;

  if v_added then
    perform public.admin_record_changes(
      'doctor_service.create', 'doctor_service', p_doctor || '/' || p_service,
      jsonb_build_array(
        jsonb_build_object('field', 'service_slug', 'before', null, 'after', p_service)));
    return jsonb_build_object('ok', true, 'code', null,
      'doctor', p_doctor, 'service', p_service);
  end if;

  return jsonb_build_object('ok', false, 'code', 'duplicate');
end;
$$;

revoke execute on function public.admin_add_doctor_service(text, text) from public, anon;
grant execute on function public.admin_add_doctor_service(text, text) to authenticated;

-- Remove one eligibility pair. Idempotent: an absent pair is still a success
-- (deleted: false) and records no audit row.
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

-- ---------------------------------------------------------------------------
-- Recurring weekly hours (doctor availability)
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_weekly_hours(p_doctor text)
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
    'weekly_hours', public.admin_weekly_hours_snapshot(p_doctor));
end;
$$;

revoke execute on function public.admin_list_weekly_hours(text) from public, anon;
grant execute on function public.admin_list_weekly_hours(text) to authenticated;

-- Add one recurring window. Strict body: exactly {weekday, starts_at_local,
-- ends_at_local}; ends must be strictly after starts ('HH:MM' both).
create or replace function public.admin_add_weekly_hours(
  p_doctor text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array[
    'weekday', 'starts_at_local', 'ends_at_local'];
  v_unknown text;
  v_weekday int;
  v_starts text;
  v_ends text;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;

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

  if not coalesce(p_patch ? 'weekday', false)
     or jsonb_typeof(p_patch -> 'weekday') is distinct from 'number'
     or (p_patch ->> 'weekday') !~ '^-?[0-9]+$'
     or (p_patch ->> 'weekday')::int not between 0 and 6 then
    return jsonb_build_object('ok', false, 'code', 'invalid_weekday');
  end if;
  v_weekday := (p_patch ->> 'weekday')::int;

  v_starts := btrim(coalesce(p_patch ->> 'starts_at_local', ''));
  v_ends := btrim(coalesce(p_patch ->> 'ends_at_local', ''));
  if not public.admin_is_local_time(v_starts)
     or not public.admin_is_local_time(v_ends) then
    return jsonb_build_object('ok', false, 'code', 'invalid_time');
  end if;
  if v_ends <= v_starts then
    return jsonb_build_object('ok', false, 'code', 'invalid_window');
  end if;

  perform 1 from public.doctors where slug = p_doctor for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  -- Exact duplicates keep their distinct verdict (the unique constraint would
  -- also catch them, but the pre-check makes the result independent of the
  -- constraint and stable under the lock held for this doctor).
  perform 1 from public.doctor_weekly_hours w
    where w.doctor_slug = p_doctor
      and w.weekday = v_weekday
      and w.starts_at_local = v_starts::time
      and w.ends_at_local = v_ends::time
    limit 1;
  if found then
    return jsonb_build_object('ok', false, 'code', 'duplicate');
  end if;

  -- Half-open interval overlap for the same doctor/weekday: the availability
  -- generator walks every stored window and emits one row per window, so
  -- overlapping windows would emit the same slot start twice. The strict
  -- inequality makes adjacency (09:00-10:00 and 10:00-12:00) allowed: a new
  -- start equal to an existing end fails v_starts < existing_end, an
  -- existing start equal to the new end fails existing_start < v_ends. The
  -- doctor row FOR UPDATE lock above serializes this probe against inserts
  -- for the same doctor, so concurrent additions cannot race past it.
  perform 1 from public.doctor_weekly_hours w
    where w.doctor_slug = p_doctor
      and w.weekday = v_weekday
      and v_starts::time < w.ends_at_local
      and v_ends::time > w.starts_at_local
    limit 1;
  if found then
    return jsonb_build_object('ok', false, 'code', 'overlapping_window');
  end if;

  begin
    insert into public.doctor_weekly_hours (doctor_slug, weekday, starts_at_local, ends_at_local)
      values (p_doctor, v_weekday, v_starts::time, v_ends::time);
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'duplicate');
  end;

  perform public.admin_record_changes(
    'weekly_hours.create', 'weekly_hours',
    p_doctor || '/' || v_weekday::text || '/' || v_starts,
    jsonb_build_array(
      jsonb_build_object('field', 'weekday', 'before', null, 'after', v_weekday),
      jsonb_build_object('field', 'starts_at_local', 'before', null, 'after', v_starts),
      jsonb_build_object('field', 'ends_at_local', 'before', null, 'after', v_ends)));

  return jsonb_build_object('ok', true, 'code', null,
    'doctor', p_doctor, 'weekly_hours', public.admin_weekly_hours_snapshot(p_doctor));
end;
$$;

revoke execute on function public.admin_add_weekly_hours(text, jsonb) from public, anon;
grant execute on function public.admin_add_weekly_hours(text, jsonb) to authenticated;

-- Delete one recurring window by id. The id must belong to the doctor in the
-- path; otherwise the verdict is not_found. A deploy-safe uuid shape is
-- checked by the handler; the cast here is the database's final word.
create or replace function public.admin_delete_weekly_hours(
  p_doctor text,
  p_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.doctor_weekly_hours%rowtype;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;
  if p_id is null then
    return jsonb_build_object('ok', false, 'code', 'invalid_id');
  end if;

  delete from public.doctor_weekly_hours w
   where w.id = p_id and w.doctor_slug = p_doctor
   returning * into v_row;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  perform public.admin_record_changes(
    'weekly_hours.delete', 'weekly_hours',
    p_doctor || '/' || v_row.weekday::text || '/' || to_char(v_row.starts_at_local, 'HH24:MI'),
    jsonb_build_array(
      jsonb_build_object('field', 'id', 'before', v_row.id, 'after', null),
      jsonb_build_object('field', 'weekday', 'before', v_row.weekday, 'after', null),
      jsonb_build_object('field', 'starts_at_local', 'before',
        to_char(v_row.starts_at_local, 'HH24:MI'), 'after', null),
      jsonb_build_object('field', 'ends_at_local', 'before',
        to_char(v_row.ends_at_local, 'HH24:MI'), 'after', null)));

  return jsonb_build_object('ok', true, 'code', null, 'doctor', p_doctor);
end;
$$;

revoke execute on function public.admin_delete_weekly_hours(text, uuid)
  from public, anon;
grant execute on function public.admin_delete_weekly_hours(text, uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Date-specific schedule exceptions (leave, closures, adjusted hours)
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_schedule_exceptions(p_doctor text)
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
    'exceptions', public.admin_schedule_exceptions_snapshot(p_doctor));
end;
$$;

revoke execute on function public.admin_list_schedule_exceptions(text)
  from public, anon;
grant execute on function public.admin_list_schedule_exceptions(text)
  to authenticated;

-- Set (upsert) the full exception row for one doctor on one date. A 'closed'
-- exception must carry NO window; an 'hours' exception must carry a complete
-- window with ends strictly after starts. Reasons are optional, bounded text.
create or replace function public.admin_set_schedule_exception(
  p_doctor text,
  p_date date,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array[
    'kind', 'starts_at_local', 'ends_at_local', 'reason_ar', 'reason_en'];
  v_unknown text;
  v_kind text;
  v_starts text;
  v_ends text;
  v_reason_ar text;
  v_reason_en text;
  v_before jsonb;
  v_after jsonb;
  v_changes jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;
  if p_date is null then
    return jsonb_build_object('ok', false, 'code', 'invalid_date');
  end if;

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

  v_kind := btrim(coalesce(p_patch ->> 'kind', ''));
  if v_kind not in ('closed', 'hours') then
    return jsonb_build_object('ok', false, 'code', 'invalid_kind');
  end if;

  v_starts := nullif(btrim(coalesce(p_patch ->> 'starts_at_local', '')), '');
  v_ends := nullif(btrim(coalesce(p_patch ->> 'ends_at_local', '')), '');

  if v_kind = 'closed' then
    -- A closure replaces the whole day: any window is refused.
    if p_patch ? 'starts_at_local' and v_starts is not null then
      return jsonb_build_object('ok', false, 'code', 'invalid_window');
    end if;
    if p_patch ? 'ends_at_local' and v_ends is not null then
      return jsonb_build_object('ok', false, 'code', 'invalid_window');
    end if;
  else
    if v_starts is null or v_ends is null
       or not public.admin_is_local_time(v_starts)
       or not public.admin_is_local_time(v_ends) then
      return jsonb_build_object('ok', false, 'code', 'invalid_time');
    end if;
    if v_ends <= v_starts then
      return jsonb_build_object('ok', false, 'code', 'invalid_window');
    end if;
  end if;

  v_reason_ar := btrim(coalesce(p_patch ->> 'reason_ar', ''));
  v_reason_en := btrim(coalesce(p_patch ->> 'reason_en', ''));
  if length(v_reason_ar) > 500 or length(v_reason_en) > 500 then
    return jsonb_build_object('ok', false, 'code', 'invalid_reason');
  end if;

  perform 1 from public.doctors where slug = p_doctor for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  select public.admin_schedule_exception_row(p_doctor, p_date) into v_before;

  begin
    insert into public.schedule_exceptions
      (doctor_slug, exception_date, kind, starts_at_local, ends_at_local,
       reason_ar, reason_en)
      values (p_doctor, p_date, v_kind,
        v_starts::time, v_ends::time, v_reason_ar, v_reason_en)
      on conflict (doctor_slug, exception_date) do update
        set kind = excluded.kind,
            starts_at_local = excluded.starts_at_local,
            ends_at_local = excluded.ends_at_local,
            reason_ar = excluded.reason_ar,
            reason_en = excluded.reason_en;
  exception when check_violation then
    return jsonb_build_object('ok', false, 'code', 'invalid_window');
  end;

  v_after := public.admin_schedule_exception_row(p_doctor, p_date);
  v_changes := public.admin_field_changes(v_before, v_after, v_allowed);

  if jsonb_array_length(v_changes) > 0 then
    perform public.admin_record_changes(
      'schedule_exception.set', 'schedule_exception',
      p_doctor || '/' || p_date::text, v_changes);
  end if;

  return jsonb_build_object('ok', true, 'code', null, 'exception', v_after,
    'changes', v_changes);
end;
$$;

revoke execute on function public.admin_set_schedule_exception(text, date, jsonb)
  from public, anon;
grant execute on function public.admin_set_schedule_exception(text, date, jsonb)
  to authenticated;

-- Delete the exception row for one doctor on one date. Absent rows are 404:
-- deleting an exception that does not exist is an operator mistake worth
-- surfacing, unlike eligibility (where delete is idempotent).
create or replace function public.admin_delete_schedule_exception(
  p_doctor text,
  p_date date
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.schedule_exceptions%rowtype;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_doctor is null or btrim(p_doctor) = ''
     or p_doctor !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;
  if p_date is null then
    return jsonb_build_object('ok', false, 'code', 'invalid_date');
  end if;

  delete from public.schedule_exceptions e
   where e.doctor_slug = p_doctor and e.exception_date = p_date
   returning * into v_row;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  perform public.admin_record_changes(
    'schedule_exception.delete', 'schedule_exception',
    p_doctor || '/' || p_date::text,
    jsonb_build_array(
      jsonb_build_object('field', 'id', 'before', v_row.id, 'after', null),
      jsonb_build_object('field', 'exception_date', 'before', v_row.exception_date, 'after', null),
      jsonb_build_object('field', 'kind', 'before', v_row.kind, 'after', null),
      jsonb_build_object('field', 'starts_at_local', 'before',
        to_char(v_row.starts_at_local, 'HH24:MI'), 'after', null),
      jsonb_build_object('field', 'ends_at_local', 'before',
        to_char(v_row.ends_at_local, 'HH24:MI'), 'after', null),
      jsonb_build_object('field', 'reason_ar', 'before', v_row.reason_ar, 'after', null),
      jsonb_build_object('field', 'reason_en', 'before', v_row.reason_en, 'after', null)));

  return jsonb_build_object('ok', true, 'code', null, 'doctor', p_doctor,
    'exception_date', p_date::text);
end;
$$;

revoke execute on function public.admin_delete_schedule_exception(text, date)
  from public, anon;
grant execute on function public.admin_delete_schedule_exception(text, date)
  to authenticated;
