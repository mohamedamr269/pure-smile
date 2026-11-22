-- Issue #218: administrator-configurable service deposit policy and one
-- patient-facing clinic payment method. These values are configuration only;
-- booking state, quoting and collection are implemented in later #217 tickets.

alter table public.services
  add column if not exists deposit_percentage numeric(5, 2)
  check (deposit_percentage is null or deposit_percentage between 0 and 100);

comment on column public.services.deposit_percentage is
  'Optional deposit percentage for issue #217. NULL means unconfigured; zero explicitly exempts the service.';

alter table public.clinic_info
  add column if not exists payment_method_name text,
  add column if not exists payment_method_account text,
  add column if not exists payment_instructions_ar text,
  add column if not exists payment_instructions_en text;

alter table public.clinic_info
  add constraint clinic_info_payment_method_name_length
    check (payment_method_name is null or length(btrim(payment_method_name)) <= 100),
  add constraint clinic_info_payment_method_account_length
    check (payment_method_account is null or length(btrim(payment_method_account)) <= 200),
  add constraint clinic_info_payment_instructions_ar_length
    check (payment_instructions_ar is null or length(btrim(payment_instructions_ar)) <= 1000),
  add constraint clinic_info_payment_instructions_en_length
    check (payment_instructions_en is null or length(btrim(payment_instructions_en)) <= 1000);

comment on column public.clinic_info.payment_method_name is
  'Public clinic payment-method label shown to patients; never store API credentials here.';
comment on column public.clinic_info.payment_method_account is
  'Public payment destination identifier shown to patients (for example an account handle or wallet number).';
comment on column public.clinic_info.payment_instructions_ar is
  'Public Arabic payment instructions shown to patients.';
comment on column public.clinic_info.payment_instructions_en is
  'Public English payment instructions shown to patients.';

-- Keep the administrator projection allowlisted while adding the configured
-- percentage. `admin_list_services` and all service-write RPCs share it.
-- The new wrapper RPCs below preserve the existing core service RPC contracts
-- and handle deposit settings in the same database transaction.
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
    'deposit_percentage', s.deposit_percentage,
    'pain_level', s.pain_level,
    'icon', s.icon,
    'image_url', s.image_url,
    'is_active', s.is_active
  )
    from public.services s
   where s.slug = p_slug;
$$;
revoke execute on function public.admin_service_row(text) from public, anon, authenticated;

create or replace function public.admin_clinic_payment_settings_snapshot()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'payment_method_name', ci.payment_method_name,
    'payment_method_account', ci.payment_method_account,
    'payment_instructions_ar', ci.payment_instructions_ar,
    'payment_instructions_en', ci.payment_instructions_en
  )
    from public.clinic_info ci
   where ci.id = 1;
$$;
revoke execute on function public.admin_clinic_payment_settings_snapshot() from public, anon, authenticated;

create or replace function public.admin_get_clinic_payment_settings()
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
  select public.admin_clinic_payment_settings_snapshot() into v_settings;
  if v_settings is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  return jsonb_build_object('ok', true, 'code', null, 'settings', v_settings);
end;
$$;
revoke execute on function public.admin_get_clinic_payment_settings() from public, anon;
grant execute on function public.admin_get_clinic_payment_settings() to authenticated;

create or replace function public.admin_update_clinic_payment_settings(p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed text[] := array[
    'payment_method_name', 'payment_method_account',
    'payment_instructions_ar', 'payment_instructions_en'
  ];
  v_unknown text;
  v_field text;
  v_value jsonb;
  v_text text;
  v_max integer;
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
  select k into v_unknown from jsonb_object_keys(p_patch) k
   where k <> all(v_allowed) limit 1;
  if v_unknown is not null then
    return jsonb_build_object('ok', false, 'code', 'unknown_field');
  end if;

  foreach v_field in array v_allowed loop
    if not (p_patch ? v_field) then continue; end if;
    v_value := p_patch -> v_field;
    if v_value = 'null'::jsonb then continue; end if;
    if jsonb_typeof(v_value) is distinct from 'string' then
      return jsonb_build_object('ok', false, 'code',
        case when v_field like 'payment_instructions_%'
          then 'invalid_payment_instructions' else 'invalid_' || v_field end);
    end if;
    v_text := nullif(btrim(v_value #>> '{}'), '');
    v_max := case v_field
      when 'payment_method_name' then 100
      when 'payment_method_account' then 200
      else 1000 end;
    if length(coalesce(v_text, '')) > v_max then
      return jsonb_build_object('ok', false, 'code',
        case when v_field like 'payment_instructions_%'
          then 'invalid_payment_instructions' else 'invalid_' || v_field end);
    end if;
  end loop;

  perform 1 from public.clinic_info ci where ci.id = 1 for update;
  select public.admin_clinic_payment_settings_snapshot() into v_before;
  if v_before is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  v_after := v_before;
  foreach v_field in array v_allowed loop
    if not (p_patch ? v_field) then continue; end if;
    v_value := p_patch -> v_field;
    v_text := case when v_value = 'null'::jsonb then null
      else nullif(btrim(v_value #>> '{}'), '') end;
    v_after := jsonb_set(v_after, array[v_field], coalesce(to_jsonb(v_text), 'null'::jsonb));
  end loop;
  select public.admin_field_changes(v_before, v_after, v_allowed) into v_changes;
  if jsonb_array_length(v_changes) > 0 then
    update public.clinic_info
       set payment_method_name = v_after ->> 'payment_method_name',
           payment_method_account = v_after ->> 'payment_method_account',
           payment_instructions_ar = v_after ->> 'payment_instructions_ar',
           payment_instructions_en = v_after ->> 'payment_instructions_en',
           updated_at = now()
     where id = 1;
    insert into public.clinic_settings_audit (actor_user_id, action, changes)
      values (auth.uid(), 'update', v_changes);
  end if;
  return jsonb_build_object('ok', true, 'code', null,
    'settings', public.admin_clinic_payment_settings_snapshot(), 'changes', v_changes);
end;
$$;
revoke execute on function public.admin_update_clinic_payment_settings(jsonb) from public, anon;
grant execute on function public.admin_update_clinic_payment_settings(jsonb) to authenticated;

-- Combined API updater preserves one PATCH surface. The inner block is a
-- savepoint: if either half fails, changes and audit rows from the other half
-- roll back together.
create or replace function public.admin_update_clinic_settings_with_payment(p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment_fields text[] := array[
    'payment_method_name', 'payment_method_account',
    'payment_instructions_ar', 'payment_instructions_en'
  ];
  v_core_patch jsonb;
  v_payment_patch jsonb;
  v_core jsonb := jsonb_build_object('ok', true, 'changes', '[]'::jsonb);
  v_payment jsonb := jsonb_build_object('ok', true, 'changes', '[]'::jsonb);
  v_code text;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_patch is null or jsonb_typeof(p_patch) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'code', 'invalid_body');
  end if;
  v_core_patch := p_patch - v_payment_fields;
  v_payment_patch := p_patch - array[
    'name', 'name_en', 'tagline', 'tagline_en', 'phone', 'whatsapp', 'email',
    'address', 'address_en', 'working_hours', 'map_embed_url',
    'facebook_url', 'instagram_url', 'twitter_url', 'youtube_url', 'is_published', 'updated_at'
  ];
  begin
    if v_core_patch <> '{}'::jsonb then
      v_core := public.admin_update_clinic_settings(v_core_patch);
      if not coalesce((v_core ->> 'ok')::boolean, false) then
        v_code := v_core ->> 'code';
        raise exception using errcode = 'P0002', message = 'core_settings_failed';
      end if;
    end if;
    if v_payment_patch <> '{}'::jsonb then
      v_payment := public.admin_update_clinic_payment_settings(v_payment_patch);
      if not coalesce((v_payment ->> 'ok')::boolean, false) then
        v_code := v_payment ->> 'code';
        raise exception using errcode = 'P0002', message = 'payment_settings_failed';
      end if;
    end if;
  exception when sqlstate 'P0002' then
    return jsonb_build_object('ok', false, 'code', coalesce(v_code, 'invalid_update'));
  end;
  return jsonb_build_object(
    'ok', true, 'code', null,
    'settings', public.admin_clinic_settings_snapshot() || public.admin_clinic_payment_settings_snapshot(),
    'changes', coalesce(v_core -> 'changes', '[]'::jsonb) || coalesce(v_payment -> 'changes', '[]'::jsonb)
  );
end;
$$;
revoke execute on function public.admin_update_clinic_settings_with_payment(jsonb) from public, anon;
grant execute on function public.admin_update_clinic_settings_with_payment(jsonb) to authenticated;

create or replace function public.admin_update_service_deposit(
  p_service text,
  p_deposit_percentage jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_text text;
  v_service_slug text;
  v_percentage numeric(5, 2);
  v_before jsonb;
  v_after jsonb;
  v_changes jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_service is null or p_service !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_slug');
  end if;
  if p_deposit_percentage is null then
    return jsonb_build_object('ok', false, 'code', 'invalid_deposit_percentage');
  elsif p_deposit_percentage = 'null'::jsonb then
    v_percentage := null;
  else
    if jsonb_typeof(p_deposit_percentage) is distinct from 'number' then
      return jsonb_build_object('ok', false, 'code', 'invalid_deposit_percentage');
    end if;
    v_text := p_deposit_percentage #>> '{}';
    if v_text !~ '^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$' then
      return jsonb_build_object('ok', false, 'code', 'invalid_deposit_percentage');
    end if;
    v_percentage := v_text::numeric(5, 2);
    if v_percentage < 0 or v_percentage > 100 then
      return jsonb_build_object('ok', false, 'code', 'invalid_deposit_percentage');
    end if;
  end if;

  select public.admin_service_row(s.slug), s.slug into v_before, v_service_slug
    from public.services s where s.slug = p_service for update;
  if v_before is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  v_after := jsonb_set(v_before, '{deposit_percentage}', coalesce(to_jsonb(v_percentage), 'null'::jsonb));
  v_changes := public.admin_field_changes(v_before, v_after, array['deposit_percentage']);
  if jsonb_array_length(v_changes) > 0 then
    update public.services set deposit_percentage = v_percentage where slug = p_service;
    perform public.admin_record_changes('service.update', 'service', v_service_slug, v_changes);
  end if;
  return jsonb_build_object('ok', true, 'code', null,
    'service', public.admin_service_row(p_service), 'changes', v_changes);
end;
$$;
revoke execute on function public.admin_update_service_deposit(text, jsonb) from public, anon;
grant execute on function public.admin_update_service_deposit(text, jsonb) to authenticated;

create or replace function public.admin_create_service_with_deposit(p_patch jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_core_patch jsonb;
  v_core jsonb;
  v_deposit jsonb;
  v_code text;
  v_slug text;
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
  v_core_patch := p_patch - 'deposit_percentage';
  begin
    v_core := public.admin_create_service(v_core_patch);
    if not coalesce((v_core ->> 'ok')::boolean, false) then
      v_code := v_core ->> 'code';
      raise exception using errcode = 'P0002', message = 'service_create_failed';
    end if;
    v_slug := v_core -> 'service' ->> 'slug';
    v_changes := coalesce(v_core -> 'changes', '[]'::jsonb);
    if p_patch ? 'deposit_percentage' then
      v_deposit := public.admin_update_service_deposit(v_slug, p_patch -> 'deposit_percentage');
      if not coalesce((v_deposit ->> 'ok')::boolean, false) then
        v_code := v_deposit ->> 'code';
        raise exception using errcode = 'P0002', message = 'service_deposit_failed';
      end if;
      v_changes := v_changes || coalesce(v_deposit -> 'changes', '[]'::jsonb);
    end if;
  exception when sqlstate 'P0002' then
    return jsonb_build_object('ok', false, 'code', coalesce(v_code, 'invalid_update'));
  end;
  return jsonb_build_object('ok', true, 'code', null,
    'service', public.admin_service_row(v_slug), 'changes', v_changes);
end;
$$;
revoke execute on function public.admin_create_service_with_deposit(jsonb) from public, anon;
grant execute on function public.admin_create_service_with_deposit(jsonb) to authenticated;

create or replace function public.admin_update_service_with_deposit(
  p_service text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_core_patch jsonb;
  v_core jsonb := jsonb_build_object('ok', true, 'changes', '[]'::jsonb);
  v_deposit jsonb;
  v_code text;
  v_changes jsonb := '[]'::jsonb;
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
  v_core_patch := p_patch - 'deposit_percentage';
  begin
    if v_core_patch <> '{}'::jsonb then
      v_core := public.admin_update_service(p_service, v_core_patch);
      if not coalesce((v_core ->> 'ok')::boolean, false) then
        v_code := v_core ->> 'code';
        raise exception using errcode = 'P0002', message = 'service_update_failed';
      end if;
    end if;
    v_changes := coalesce(v_core -> 'changes', '[]'::jsonb);
    if p_patch ? 'deposit_percentage' then
      v_deposit := public.admin_update_service_deposit(p_service, p_patch -> 'deposit_percentage');
      if not coalesce((v_deposit ->> 'ok')::boolean, false) then
        v_code := v_deposit ->> 'code';
        raise exception using errcode = 'P0002', message = 'service_deposit_failed';
      end if;
      v_changes := v_changes || coalesce(v_deposit -> 'changes', '[]'::jsonb);
    end if;
  exception when sqlstate 'P0002' then
    return jsonb_build_object('ok', false, 'code', coalesce(v_code, 'invalid_update'));
  end;
  return jsonb_build_object('ok', true, 'code', null,
    'service', public.admin_service_row(p_service), 'changes', v_changes);
end;
$$;
revoke execute on function public.admin_update_service_with_deposit(text, jsonb) from public, anon;
grant execute on function public.admin_update_service_with_deposit(text, jsonb) to authenticated;
