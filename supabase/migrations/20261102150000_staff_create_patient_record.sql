-- Resolve and create staff-owned patient records atomically. Phone matching,
-- explicit reuse decisions, and candidate reviews share one transaction.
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
  v_email text := nullif(btrim(p_email), '');
  v_norm_phone text;
  v_match_count int;
  v_match record;
  v_candidate record;
  v_patient_id uuid;
  v_patient jsonb;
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

  -- Serialize same-phone creates so concurrent staff requests cannot both
  -- pass the match check and insert a duplicate or omit a candidate review.
  perform pg_advisory_xact_lock(hashtext(v_norm_phone)::bigint);

  select count(*) into v_match_count
    from public.patient_records
   where public.normalize_phone(phone) = v_norm_phone;

  if v_match_count = 1 then
    select id, full_name into v_match
      from public.patient_records
     where public.normalize_phone(phone) = v_norm_phone
     limit 1;

    if lower(btrim(v_match.full_name)) = lower(v_full_name) then
      select to_jsonb(patient) into v_patient
        from public.patient_records as patient
       where patient.id = v_match.id;
      return jsonb_build_object(
        'ok', false,
        'code', 'existing_match',
        'record', v_patient
      );
    end if;
  end if;

  insert into public.patient_records (full_name, phone, email)
  values (v_full_name, v_phone, v_email)
  returning id into v_patient_id;

  if v_match_count > 0 then
    for v_candidate in
      select id
        from public.patient_records
       where public.normalize_phone(phone) = v_norm_phone
         and id <> v_patient_id
    loop
      insert into public.patient_candidate_reviews (
        patient_record_id, candidate_patient_record_id, status
      ) values (
        v_patient_id, v_candidate.id, 'pending'
      ) on conflict do nothing;
    end loop;
  end if;

  select to_jsonb(patient) into v_patient
    from public.patient_records as patient
   where patient.id = v_patient_id;

  return jsonb_build_object('ok', true, 'record', v_patient);
end;
$$;

revoke execute on function public.staff_create_patient_record(text, text, text) from public, anon;
grant execute on function public.staff_create_patient_record(text, text, text) to authenticated;
