-- Forward fix for integer-to-JSONB conversion in the doctor patch validator.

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
