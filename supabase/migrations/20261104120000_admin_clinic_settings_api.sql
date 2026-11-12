-- Administrator clinic-settings API (issue #68).
--
-- The admin Edge Function (`supabase/functions/admin-clinic-api`) forwards the
-- caller's Supabase access token to PostgREST with the anon key; these
-- SECURITY DEFINER functions re-verify the staff identity themselves on every
-- call. The dedicated administrator-audience credential from issue #63 is
-- checked in the handler, but the active-administrator role check ALWAYS
-- re-runs here too, so patient tokens, receptionist tokens, and inactive
-- staff are denied even when they hit the route (or these RPCs) directly.
--
-- Supported operations:
--   * admin_get_clinic_settings() — allowlisted read of the singleton
--     public.clinic_info row (the same public settings the discovery API
--     publishes when the row is published).
--   * admin_update_clinic_settings(p_patch) — strict field-allowlisted update:
--     unknown keys, empty patches, and out-of-bounds values are refused; only
--     provided fields move; the update, its before/after change list, and the
--     acting administrator are recorded together in clinic_settings_audit.
--
-- No secrets (access tokens, audience credential, service-role key) are
-- stored, returned, or logged here: the audit row records only public setting
-- values and the acting administrator's user id.

-- ---------------------------------------------------------------------------
-- Audit trail for administrative clinic-settings changes. Append-only from
-- the API seam: no INSERT/UPDATE/DELETE grant for anon or authenticated
-- (only this migration's SECURITY DEFINER RPC writes to it, and future
-- operator tooling may do the same under service_role).
-- ---------------------------------------------------------------------------
create table if not exists public.clinic_settings_audit (
  id uuid primary key default gen_random_uuid(),
  action text not null check (action in ('update')),
  actor_user_id uuid references auth.users (id) on delete set null,
  -- Ordered list of {field, before, after} for the settings that moved.
  -- Public display values only; never tokens or credentials.
  changes jsonb not null check (jsonb_typeof(changes) = 'array'),
  created_at timestamptz not null default now()
);

create index if not exists clinic_settings_audit_created_idx
  on public.clinic_settings_audit (created_at desc);

alter table public.clinic_settings_audit enable row level security;
revoke all on table public.clinic_settings_audit from anon, authenticated;
grant select on public.clinic_settings_audit to authenticated;

create policy "Administrators can read clinic settings audit"
  on public.clinic_settings_audit for select
  to authenticated
  using (public.is_clinic_administrator());

-- ---------------------------------------------------------------------------
-- Internal allowlisted projection of the settings row, shared by the read and
-- update RPCs so their field lists can never drift apart. It carries nothing
-- beyond the display values the discovery API already publishes for a
-- published row (plus updated_at, which the administrator reads for
-- staleness). Internal seam: revoked from the API roles.
-- ---------------------------------------------------------------------------
create or replace function public.admin_clinic_settings_snapshot()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'name', ci.name,
    'name_en', ci.name_en,
    'tagline', ci.tagline,
    'tagline_en', ci.tagline_en,
    'phone', ci.phone,
    'whatsapp', ci.whatsapp,
    'email', ci.email,
    'address', ci.address,
    'address_en', ci.address_en,
    'working_hours', ci.working_hours,
    'map_embed_url', ci.map_embed_url,
    'facebook_url', ci.facebook_url,
    'instagram_url', ci.instagram_url,
    'twitter_url', ci.twitter_url,
    'youtube_url', ci.youtube_url,
    'is_published', ci.is_published,
    'updated_at', ci.updated_at
  )
    from public.clinic_info ci
   where ci.id = 1;
$$;

revoke execute on function public.admin_clinic_settings_snapshot() from public, anon, authenticated;

create or replace function public.admin_get_clinic_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_settings jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  select public.admin_clinic_settings_snapshot() into v_settings;
  if v_settings is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  return jsonb_build_object('ok', true, 'code', null, 'settings', v_settings);
end;
$$;

revoke execute on function public.admin_get_clinic_settings() from public, anon;
grant execute on function public.admin_get_clinic_settings() to authenticated;

create or replace function public.admin_update_clinic_settings(p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- Exactly the supported settings fields; anything else is refused, never
  -- ignored.
  v_allowed text[] := array[
    'name', 'name_en', 'tagline', 'tagline_en', 'phone', 'whatsapp', 'email',
    'address', 'address_en', 'working_hours', 'map_embed_url',
    'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url',
    'is_published'
  ];
  v_url_fields text[] := array[
    'map_embed_url', 'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url'
  ];
  v_unknown text;
  v_key text;
  v_text text;
  v_value jsonb;
  v_item jsonb;
  v_before jsonb;
  v_after jsonb;
  v_changes jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_patch is null or jsonb_typeof(p_patch) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_body');
  end if;

  if not exists (select 1 from jsonb_object_keys(p_patch) limit 1) then
    return jsonb_build_object('ok', false, 'code', 'empty_update');
  end if;

  select k into v_unknown
    from jsonb_object_keys(p_patch) k
   where k <> all(v_allowed)
   limit 1;
  if v_unknown is not null then
    return jsonb_build_object('ok', false, 'code', 'unknown_field');
  end if;

  -- Strict per-field validation: every rule mirrors the handler, and the
  -- database keeps the final word because these RPCs are granted directly to
  -- authenticated too.
  if p_patch ? 'name' then
    v_text := btrim(p_patch ->> 'name');
    if v_text is null or length(v_text) not between 1 and 200 then
      return jsonb_build_object('ok', false, 'code', 'invalid_name');
    end if;
  end if;
  if p_patch ? 'name_en' then
    v_text := btrim(p_patch ->> 'name_en');
    if v_text is null or length(v_text) not between 1 and 200 then
      return jsonb_build_object('ok', false, 'code', 'invalid_name');
    end if;
  end if;

  if p_patch ? 'tagline' then
    v_text := btrim(p_patch ->> 'tagline');
    if v_text is null or length(v_text) > 500 then
      return jsonb_build_object('ok', false, 'code', 'invalid_tagline');
    end if;
  end if;
  if p_patch ? 'tagline_en' then
    v_text := btrim(p_patch ->> 'tagline_en');
    if v_text is null or length(v_text) > 500 then
      return jsonb_build_object('ok', false, 'code', 'invalid_tagline');
    end if;
  end if;

  if p_patch ? 'address' then
    v_text := btrim(p_patch ->> 'address');
    if v_text is null or length(v_text) > 500 then
      return jsonb_build_object('ok', false, 'code', 'invalid_address');
    end if;
  end if;
  if p_patch ? 'address_en' then
    v_text := btrim(p_patch ->> 'address_en');
    if v_text is null or length(v_text) > 500 then
      return jsonb_build_object('ok', false, 'code', 'invalid_address');
    end if;
  end if;

  -- Bounds mirror the clinic_info check constraints.
  if p_patch ? 'phone' then
    v_text := btrim(p_patch ->> 'phone');
    if v_text is null or length(v_text) not between 5 and 32 then
      return jsonb_build_object('ok', false, 'code', 'invalid_phone');
    end if;
  end if;
  if p_patch ? 'whatsapp' then
    v_text := btrim(p_patch ->> 'whatsapp');
    if v_text is null or length(v_text) not between 5 and 32 then
      return jsonb_build_object('ok', false, 'code', 'invalid_phone');
    end if;
  end if;

  if p_patch ? 'email' then
    v_text := btrim(p_patch ->> 'email');
    if v_text is null or length(v_text) not between 1 and 200
       or v_text !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
      return jsonb_build_object('ok', false, 'code', 'invalid_email');
    end if;
  end if;

  -- working_hours stays presentation data: an array (max 10 display rows) of
  -- objects with exactly {day, dayEn, time, timeEn}, trimmed non-empty text.
  if p_patch ? 'working_hours' then
    v_value := p_patch -> 'working_hours';
    if jsonb_typeof(v_value) is distinct from 'array' then
      return jsonb_build_object('ok', false, 'code', 'invalid_working_hours');
    end if;
    if jsonb_array_length(v_value) > 10 then
      return jsonb_build_object('ok', false, 'code', 'invalid_working_hours');
    end if;
    for v_item in select * from jsonb_array_elements(v_value) loop
      if jsonb_typeof(v_item) is distinct from 'object'
         or (select count(*) from jsonb_object_keys(v_item)) <> 4 then
        return jsonb_build_object('ok', false, 'code', 'invalid_working_hours');
      end if;
      foreach v_key in array array['day', 'dayEn', 'time', 'timeEn'] loop
        if not (v_key in (select k from jsonb_object_keys(v_item))) then
          return jsonb_build_object('ok', false, 'code', 'invalid_working_hours');
        end if;
        v_text := btrim(v_item ->> v_key);
        if v_text is null or length(v_text) not between 1 and 200 then
          return jsonb_build_object('ok', false, 'code', 'invalid_working_hours');
        end if;
      end loop;
    end loop;
  end if;

  -- URL fields are strings or JSON null (explicit clear); otherwise they must
  -- be absolute http(s) URLs within a sane length.
  foreach v_key in array v_url_fields loop
    if p_patch ? v_key then
      v_value := p_patch -> v_key;
      if v_value = 'null'::jsonb then
        -- Explicit clear is supported for these nullable columns.
      elsif jsonb_typeof(v_value) is distinct from 'string' then
        return jsonb_build_object('ok', false, 'code', 'invalid_url');
      else
        v_text := btrim(v_value #>> '{}');
        if v_text is not null
           and (v_text !~ '^https?://' or length(v_text) > 500) then
          return jsonb_build_object('ok', false, 'code', 'invalid_url');
        end if;
      end if;
    end if;
  end loop;

  if (p_patch ? 'is_published')
     and jsonb_typeof(p_patch -> 'is_published') is distinct from 'boolean' then
    return jsonb_build_object('ok', false, 'code', 'invalid_is_published');
  end if;

  select to_jsonb(ci.*) into v_before
    from public.clinic_info ci
   where ci.id = 1
   for update;
  if v_before is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  -- The merge moves only provided (already validated) fields.
  v_after := v_before || p_patch;

  select coalesce(
    jsonb_agg(
      jsonb_build_object('field', k, 'before', v_before -> k, 'after', v_after -> k)
      order by k
    ), '[]'::jsonb
  ) into v_changes
    from jsonb_object_keys(p_patch) k
   where v_before -> k is distinct from v_after -> k;

  if jsonb_array_length(v_changes) = 0 then
    -- Nothing actually changed: no row rewrite, no audit noise.
    return jsonb_build_object('ok', true, 'code', null,
      'settings', public.admin_clinic_settings_snapshot(),
      'changes', '[]'::jsonb);
  end if;

  update public.clinic_info
     set name = btrim(v_after ->> 'name'),
         name_en = btrim(v_after ->> 'name_en'),
         tagline = btrim(v_after ->> 'tagline'),
         tagline_en = btrim(v_after ->> 'tagline_en'),
         phone = btrim(v_after ->> 'phone'),
         whatsapp = btrim(v_after ->> 'whatsapp'),
         email = btrim(v_after ->> 'email'),
         address = btrim(v_after ->> 'address'),
         address_en = btrim(v_after ->> 'address_en'),
         working_hours = v_after -> 'working_hours',
         map_embed_url = nullif(btrim(v_after ->> 'map_embed_url'), ''),
         facebook_url = nullif(btrim(v_after ->> 'facebook_url'), ''),
         instagram_url = nullif(btrim(v_after ->> 'instagram_url'), ''),
         twitter_url = nullif(btrim(v_after ->> 'twitter_url'), ''),
         youtube_url = nullif(btrim(v_after ->> 'youtube_url'), ''),
         is_published = (v_after ->> 'is_published')::boolean,
         updated_at = now()
   where id = 1;

  insert into public.clinic_settings_audit (actor_user_id, action, changes)
    values (auth.uid(), 'update', v_changes);

  return jsonb_build_object('ok', true, 'code', null,
    'settings', public.admin_clinic_settings_snapshot(),
    'changes', v_changes);
end;
$$;

revoke execute on function public.admin_update_clinic_settings(jsonb) from public, anon;
grant execute on function public.admin_update_clinic_settings(jsonb) to authenticated;
