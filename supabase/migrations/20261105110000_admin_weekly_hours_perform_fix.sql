-- Forward fix for admin_add_weekly_hours: PL/pgSQL existence probes must use
-- PERFORM (SELECT without INTO is invalid in a function body).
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