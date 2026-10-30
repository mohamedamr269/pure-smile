-- Staff appointment roster: filtered, sorted, paginated server-side search (issue #28).
--
--   * One shared RPC seam for the receptionist and the administrator:
--     `staff_appointment_roster` — a date window (default = today in
--     Africa/Cairo; the browser can scope a date range or ask for all dates),
--     an optional doctor slug, an optional status, and one live partial
--     search query across the readable Booking ID, the readable Patient ID,
--     the patient name, the phone, and the e-mail. Every filter combines
--     with the others (AND semantics between dimensions).
--   * Bounded pagination: limit clamped to 1..100 and offset kept >= 0; the
--     exact filtered total is returned with the page so the browser never
--     pulls the full appointment history to filter it client-side.
--   * Phone search normalizes punctuation and the Egyptian country prefix
--     (+20... <-> 0...) via the existing `normalize_phone`, and matches
--     partial digit sequences anywhere in the stored number, including
--     middle digits.
--   * Readable identifiers continue (issues #25/#26): partial fragments of
--     `booking_reference` (the Booking ID) and `patient_code` (the Patient
--     ID) match by contained fragment, tolerant of separators/case.
--   * Sorting stays by appointment date/time: newest-first (default) or
--     oldest-first; legacy rows without `starts_at` fall back to their
--     local Cairo date/time columns so they never paginate nondeterministically.
--   * Staff-only by construction: the function is security definer ONLY to
--     serve the join/render columns, gated on `is_staff()` for every call,
--     and never granted to anon. Appointment RLS and the public self-service
--     surface are unchanged; anonymous callers cannot read appointment
--     details through this gap and no RLS policy is broadened.

create or replace function public.staff_appointment_roster(
  p_date_from date default null,
  p_date_to date default null,
  p_doctor text default null,
  p_status text default null,
  p_query text default null,
  p_sort text default 'newest',
  p_limit integer default 20,
  p_offset integer default 0,
  p_all_dates boolean default false
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_date_from date;
  v_date_to date;
  v_doctor text := nullif(btrim(coalesce(p_doctor, '')), '');
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
  v_sort text := coalesce(nullif(btrim(coalesce(p_sort, '')), ''), 'newest');
  v_limit int := coalesce(p_limit, 20);
  v_offset int := coalesce(p_offset, 0);
  v_all_dates boolean := coalesce(p_all_dates, false);
  v_search text := btrim(coalesce(p_query, ''));
  v_rows jsonb;
  v_total bigint;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'rows', '[]'::jsonb, 'total', 0);
  end if;

  -- Default date window: today in Africa/Cairo (clinic clock), narrowing to
  -- a single day unless the caller widens either end.
  v_date_from := coalesce(p_date_from, (now() at time zone 'Africa/Cairo')::date);
  v_date_to := coalesce(p_date_to, v_date_from);
  if v_date_from > v_date_to then
    -- Clamp an inverted range so the window stays valid.
    v_date_to := v_date_from;
  end if;

  if v_status is not null
     and v_status not in ('pending', 'confirmed', 'cancelled', 'completed') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status', 'rows', '[]'::jsonb, 'total', 0);
  end if;

  if v_limit < 1 then v_limit := 1; end if;
  if v_limit > 100 then v_limit := 100; end if;
  if v_offset < 0 then v_offset := 0; end if;
  if v_sort not in ('newest', 'oldest') then
    v_sort := 'newest';
  end if;

  with found as (
    select
      jsonb_build_object(
        'id', a.id,
        'booking_reference', a.booking_reference,
        'patient_code', pr.patient_code,
        'patient_record_id', a.patient_record_id,
        'doctor', a.doctor,
        'doctor_l10n', jsonb_build_object('ar', d.name_ar, 'en', d.name_en),
        'service', a.service,
        'service_l10n', jsonb_build_object('ar', s.name_ar, 'en', s.name_en),
        'status', a.status,
        'full_name', a.full_name,
        'phone', a.phone,
        'email', a.email,
        'notes', a.notes,
        'appointment_date', a.appointment_date,
        'appointment_time', a.appointment_time,
        'starts_at', a.starts_at,
        'ends_at', a.ends_at,
        'duration_minutes', a.duration_minutes,
        'buffer_minutes', a.buffer_minutes,
        'needs_reconciliation', a.needs_reconciliation,
        'created_at', a.created_at
      ) as result,
      case
        when v_sort = 'oldest' then coalesce(
          extract(epoch from a.starts_at),
          extract(epoch from (
            a.appointment_date::timestamp
              + (to_timestamp(a.appointment_time, 'HH12:MI AM'))::time
          )),
          extract(epoch from a.created_at)
        )
        else -coalesce(
          extract(epoch from a.starts_at),
          extract(epoch from (
            a.appointment_date::timestamp
              + (to_timestamp(a.appointment_time, 'HH12:MI AM'))::time
          )),
          extract(epoch from a.created_at)
        )
      end as ord,
      a.id as row_id
      from public.appointments a
      left join public.patient_records pr on pr.id = a.patient_record_id
      left join public.doctors d on d.slug = a.doctor
      left join public.services s on s.slug = a.service
      cross join lateral (
        select
          public.normalize_phone(p_query) as norm_phone,
          regexp_replace(btrim(coalesce(p_query, '')), '[%_]', ' ', 'g') as text_query,
          upper(regexp_replace(btrim(coalesce(p_query, '')), '[^A-Za-z0-9]', '', 'g')) as id_query
      ) q
     where (
            v_all_dates
         or a.appointment_date between v_date_from and v_date_to
           )
       and (v_doctor is null or a.doctor = v_doctor)
       and (v_status is null or a.status = v_status)
       and (
            v_search = ''
         or (q.text_query <> '' and a.full_name ilike '%' || q.text_query || '%')
         or (q.text_query <> '' and coalesce(a.email, '') ilike '%' || q.text_query || '%')
         or (q.norm_phone <> '' and public.normalize_phone(a.phone) like '%' || q.norm_phone || '%')
         -- Partial readable Booking ID (issue #26): any contained fragment
         -- of the fixed 8-character reference.
         or (length(q.id_query) between 2 and 8
             and a.booking_reference like '%' || q.id_query || '%')
         -- Partial readable Patient ID (issue #25): prefix (typed "P...") or
         -- an internal fragment, matching the roster-consistent semantics
         -- used by search_patient_records.
         or (length(q.id_query) between 2 and 7
             and q.id_query like 'P%'
             and coalesce(pr.patient_code, '') like q.id_query || '%')
         or (length(q.id_query) between 3 and 7
             and coalesce(pr.patient_code, '') like '%' || q.id_query || '%')
           )
  ),
  matched as (
    -- The exact filtered total: counted BEFORE the page cut, so an offset
    -- past the end still reports how many rows matched.
    select count(*) as total
      from found
  ),
  paged as (
    -- Page AFTER the stable sort: position 0 is the row the UI would show
    -- first, so offset pages ride the same ordering the browser displays.
    select result,
           (row_number() over (order by ord, row_id) - 1) as position
      from found
  )
  select coalesce(jsonb_agg(result order by position), '[]'::jsonb)
       , (select total from matched)
    into v_rows, v_total
    from paged
   where position >= v_offset
     and position < v_offset + v_limit;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'rows', coalesce(v_rows, '[]'::jsonb),
    'total', v_total,
    'date_from', case when v_all_dates then null else v_date_from end,
    'date_to', case when v_all_dates then null else v_date_to end
  );
end;
$$;

revoke execute on function public.staff_appointment_roster(date, date, text, text, text, text, integer, integer, boolean)
  from public, anon;
grant execute on function public.staff_appointment_roster(date, date, text, text, text, text, integer, integer, boolean)
  to authenticated;
