-- Prevent staff from creating a new profile when its phone OR email already
-- belongs to a patient. Existing profiles are returned for explicit selection.
create or replace function public.staff_create_patient_record(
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
  v_full_name text := btrim(coalesce(p_full_name, ''));
  v_phone text := btrim(coalesce(p_phone, ''));
  v_email text := nullif(lower(btrim(p_email)), '');
  v_norm_phone text;
  v_patient_id uuid;
  v_patient jsonb;
  v_matches jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if length(v_full_name) < 2 then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;
  if length(v_phone) < 6 then
    return jsonb_build_object('ok', false, 'code', 'invalid_phone');
  end if;
  if v_email is not null and v_email !~ '^[^@]+@[^@]+\.[^@]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;

  v_norm_phone := public.normalize_phone(v_phone);
  if length(v_norm_phone) < 6 then
    return jsonb_build_object('ok', false, 'code', 'invalid_phone');
  end if;

  -- Every caller locks phone first, then email, preventing parallel creates
  -- that share either contact field from both passing the lookup.
  perform pg_advisory_xact_lock(hashtext('patient-phone:' || v_norm_phone)::bigint);
  if v_email is not null then
    perform pg_advisory_xact_lock(hashtext('patient-email:' || v_email)::bigint);
  end if;

  select coalesce(jsonb_agg(to_jsonb(matches) order by lower(matches.full_name)), '[]'::jsonb)
    into v_matches
    from (
      select distinct patient.id, patient.patient_code, patient.full_name, patient.phone,
             patient.email, patient.created_at, patient.updated_at
        from public.patient_records as patient
       where public.normalize_phone(patient.phone) = v_norm_phone
          or (v_email is not null and lower(btrim(coalesce(patient.email, ''))) = v_email)
    ) as matches;

  if jsonb_array_length(v_matches) > 0 then
    return jsonb_build_object('ok', false, 'code', 'duplicate_contact', 'matches', v_matches);
  end if;

  insert into public.patient_records (full_name, phone, email)
  values (v_full_name, v_phone, v_email)
  returning id into v_patient_id;

  select to_jsonb(patient) into v_patient
    from public.patient_records as patient
   where patient.id = v_patient_id;

  return jsonb_build_object('ok', true, 'record', v_patient);
end;
$$;

revoke execute on function public.staff_create_patient_record(text, text, text) from public, anon;
grant execute on function public.staff_create_patient_record(text, text, text) to authenticated;
