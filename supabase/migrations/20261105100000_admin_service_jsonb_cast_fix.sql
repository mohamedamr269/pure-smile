
-- Correct duration/buffer JSONB serialization in admin service validation.
-- The original validator cast integers directly to jsonb, which PostgreSQL
-- rejects at runtime when creating or updating a service.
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
