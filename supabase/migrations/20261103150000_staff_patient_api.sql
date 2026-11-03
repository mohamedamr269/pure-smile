-- Bounded, field-allowlisted patient search and direct record reads for the
-- authenticated staff patient API (issue #66). The caller's JWT is forwarded
-- to PostgREST; these SECURITY DEFINER functions still authorize via is_staff.
create or replace function public.staff_search_patient_records(
  p_query text,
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
  v_query text := btrim(coalesce(p_query, ''));
  v_digits text;
  v_text text;
  v_id text;
  v_limit integer := greatest(1, least(coalesce(p_limit, 20), 50));
  v_offset integer := greatest(0, least(coalesce(p_offset, 0), 10000));
  v_total bigint;
  v_items jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if length(v_query) < 2 or length(v_query) > 100 then
    return jsonb_build_object('ok', false, 'code', 'invalid_query');
  end if;

  v_digits := public.normalize_phone(v_query);
  v_text := replace(replace(replace(v_query, chr(92), ' '), '%', ' '), '_', ' ');
  v_id := upper(regexp_replace(v_query, '[^A-Za-z0-9]', '', 'g'));

  with matches as materialized (
    select p.id, p.patient_code, p.full_name, p.phone, p.email,
           p.date_of_birth, p.gender, p.created_at, p.updated_at,
           case
             when upper(p.patient_code) = v_id then 0
             when v_id like 'P%' and p.patient_code ilike v_id || '%' then 1
             when length(v_id) >= 3 and p.patient_code ilike '%' || v_id || '%' then 2
             when v_digits <> '' and public.normalize_phone(p.phone) = v_digits then 3
             when v_digits <> '' and public.normalize_phone(p.phone) like '%' || v_digits || '%' then 4
             when lower(coalesce(p.email, '')) = lower(v_query) then 5
             else 6
           end as rank
      from public.patient_records p
     where p.full_name ilike '%' || v_text || '%'
        or coalesce(p.email, '') ilike '%' || v_text || '%'
        or (v_digits <> '' and public.normalize_phone(p.phone) like '%' || v_digits || '%')
        or (v_id like 'P%' and length(v_id) between 2 and 7 and p.patient_code ilike v_id || '%')
        or (length(v_id) between 3 and 7 and p.patient_code ilike '%' || v_id || '%')
  )
  select count(*), coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', page.id,
      'patient_code', page.patient_code,
      'full_name', page.full_name,
      'phone', page.phone,
      'email', page.email,
      'date_of_birth', page.date_of_birth,
      'gender', page.gender,
      'created_at', page.created_at,
      'updated_at', page.updated_at
    ) order by page.rank, lower(page.full_name), page.id)
      from (
        select * from matches
         order by rank, lower(full_name), id
         limit v_limit offset v_offset
      ) page
  ), '[]'::jsonb)
    into v_total, v_items
    from matches;

  return jsonb_build_object('ok', true, 'items', v_items, 'total', v_total,
                            'limit', v_limit, 'offset', v_offset);
end;
$$;
revoke execute on function public.staff_search_patient_records(text, integer, integer) from public, anon;
grant execute on function public.staff_search_patient_records(text, integer, integer) to authenticated;

create or replace function public.staff_get_patient_record(p_patient_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_patient jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  select jsonb_build_object(
    'id', p.id, 'patient_code', p.patient_code, 'full_name', p.full_name,
    'phone', p.phone, 'email', p.email, 'date_of_birth', p.date_of_birth,
    'gender', p.gender, 'created_at', p.created_at, 'updated_at', p.updated_at
  ) into v_patient
    from public.patient_records p
   where p.id = p_patient_id;
  if v_patient is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  return jsonb_build_object('ok', true, 'patient', v_patient);
end;
$$;
revoke execute on function public.staff_get_patient_record(uuid) from public, anon;
grant execute on function public.staff_get_patient_record(uuid) to authenticated;

-- Extend the existing duplicate-safe create path with the optional profile
-- demographics used by CRM, in the same transaction as the insert.
create or replace function public.staff_create_patient_profile(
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
  v_result jsonb;
  v_id uuid;
  v_gender text := nullif(lower(btrim(coalesce(p_gender, ''))), '');
  v_patient jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;
  if p_date_of_birth is not null and (p_date_of_birth > current_date or p_date_of_birth < date '1900-01-01') then
    return jsonb_build_object('ok', false, 'code', 'invalid_dob');
  end if;
  if v_gender is not null and v_gender not in ('male', 'female', 'other') then
    return jsonb_build_object('ok', false, 'code', 'invalid_gender');
  end if;

  v_result := public.staff_create_patient_record(p_full_name, p_phone, p_email);
  if v_result ->> 'ok' is distinct from 'true' then
    return v_result;
  end if;
  v_id := (v_result -> 'record' ->> 'id')::uuid;

  update public.patient_records
     set date_of_birth = p_date_of_birth,
         gender = v_gender,
         updated_at = now()
   where id = v_id;
  select jsonb_build_object(
    'id', p.id, 'patient_code', p.patient_code, 'full_name', p.full_name,
    'phone', p.phone, 'email', p.email, 'date_of_birth', p.date_of_birth,
    'gender', p.gender, 'created_at', p.created_at, 'updated_at', p.updated_at
  ) into v_patient
    from public.patient_records p
   where p.id = v_id;
  return jsonb_build_object('ok', true, 'record', v_patient);
end;
$$;
revoke execute on function public.staff_create_patient_profile(text, text, text, date, text) from public, anon;
grant execute on function public.staff_create_patient_profile(text, text, text, date, text) to authenticated;
