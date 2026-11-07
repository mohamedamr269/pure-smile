-- Issue #86: show the saved appointment-time prices in patient and staff
-- records without inventing historical amounts.
--
-- The booking-time price snapshots from issue #85
-- (`appointment_services.price_egp`, `appointments.total_price_egp`) are
-- already carried by `self_service_get` and `staff_appointment_roster`
-- (both re-created in 20261106140000_doctor_service_pricing.sql). Only the
-- staff patient-history payload (`get_patient_profile`) omitted them, so this
-- migration re-creates that RPC with the saved per-service amounts and the
-- saved visit total added to its JSON projection.
--
-- Display doctrine (accepted criteria #3/#4/#5):
--   * The payload only READS the immutable snapshots; editing current
--     `services` / `doctor_services` prices never rewrites them, so consumers
--     could never reconstruct a legacy amount by re-quoting the catalog —
--     the fallback rows keep `price_egp` NULL for pre-#47 single-service
--     appointments, and `total_price_egp` stays NULL for pre-#85 visits.
--   * No clinical data is added: the projection still carries booking
--     contact, scheduling, and service labels only.
--   * The patient history remains a staff-only seam — execution is granted to
--     `authenticated` staff via `is_staff()` exactly as before. No new
--     patient lookup by booking reference is introduced anywhere.
--
-- Schema is untouched: no new columns, tables, or policy changes.

create or replace function public.get_patient_profile(p_patient_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_patient record;
  v_appointments jsonb;
  v_contact_logs jsonb;
  v_notes jsonb;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  select id, patient_code, full_name, phone, email, date_of_birth, gender, created_at, updated_at
    into v_patient
    from public.patient_records
   where id = p_patient_id;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  -- Load all appointments for this patient with itemized services and the
  -- saved (immutable, booking-time) price snapshot; legacy appointments keep
  -- the NULL amounts that the views render as an explicit unpriced state.
  select coalesce(jsonb_agg(appt_json order by appt_json ->> 'starts_at' desc), '[]'::jsonb)
    into v_appointments
    from (
      select jsonb_build_object(
        'id', a.id,
        'booking_reference', a.booking_reference,
        'doctor', a.doctor,
        'doctor_name_ar', coalesce(d.name_ar, a.doctor),
        'doctor_name_en', coalesce(d.name_en, a.doctor),
        'service', a.service,
        'starts_at', a.starts_at,
        'ends_at', a.ends_at,
        'status', a.status,
        'duration_minutes', a.duration_minutes,
        'buffer_minutes', a.buffer_minutes,
        'appointment_date', a.appointment_date,
        'appointment_time', a.appointment_time,
        'created_at', a.created_at,
        'total_price_egp', a.total_price_egp,
        'services', coalesce(
          (
            select jsonb_agg(
              jsonb_build_object(
                'service', aps.service,
                'position', aps.position,
                'duration_minutes', aps.duration_minutes,
                'buffer_minutes', aps.buffer_minutes,
                'price_egp', aps.price_egp,
                'name_ar', coalesce(s.name_ar, aps.service),
                'name_en', coalesce(s.name_en, aps.service)
              ) order by aps.position
            )
            from public.appointment_services aps
            left join public.services s on s.slug = aps.service
            where aps.appointment_id = a.id
          ),
          case
            when a.service is not null then
              jsonb_build_array(
                jsonb_build_object(
                  'service', a.service,
                  'position', 0,
                  'duration_minutes', a.duration_minutes,
                  'buffer_minutes', a.buffer_minutes,
                  'price_egp', null::numeric,
                  'name_ar', coalesce((select s2.name_ar from public.services s2 where s2.slug = a.service), a.service),
                  'name_en', coalesce((select s2.name_en from public.services s2 where s2.slug = a.service), a.service)
                )
              )
            else '[]'::jsonb
          end
        )
      ) as appt_json
      from public.appointments a
      left join public.doctors d on d.slug = a.doctor
      where a.patient_record_id = p_patient_id
    ) sub;

  -- Load contact logs with staff author display
  select coalesce(jsonb_agg(cl_json order by cl_json ->> 'contact_time' desc), '[]'::jsonb)
    into v_contact_logs
    from (
      select jsonb_build_object(
        'id', cl.id,
        'contact_time', cl.contact_time,
        'channel', cl.channel,
        'direction', cl.direction,
        'summary', cl.summary,
        'staff_id', cl.staff_id,
        'staff_name', coalesce(sm.display_name, 'Staff'),
        'created_at', cl.created_at
      ) as cl_json
      from public.patient_contact_logs cl
      left join public.staff_members sm on sm.user_id = cl.staff_id
      where cl.patient_record_id = p_patient_id
    ) cl_sub;

  -- Load admin notes with staff author display
  select coalesce(jsonb_agg(n_json order by n_json ->> 'created_at' desc), '[]'::jsonb)
    into v_notes
    from (
      select jsonb_build_object(
        'id', an.id,
        'note', an.note,
        'staff_id', an.staff_id,
        'staff_name', coalesce(sm.display_name, 'Staff'),
        'created_at', an.created_at
      ) as n_json
      from public.patient_admin_notes an
      left join public.staff_members sm on sm.user_id = an.staff_id
      where an.patient_record_id = p_patient_id
    ) n_sub;

  return jsonb_build_object(
    'ok', true,
    'patient', jsonb_build_object(
      'id', v_patient.id,
      'patient_code', v_patient.patient_code,
      'full_name', v_patient.full_name,
      'phone', v_patient.phone,
      'email', v_patient.email,
      'date_of_birth', v_patient.date_of_birth,
      'gender', v_patient.gender,
      'created_at', v_patient.created_at,
      'updated_at', v_patient.updated_at
    ),
    'appointments', v_appointments,
    'contact_logs', v_contact_logs,
    'notes', v_notes
  );
end;
$$;
revoke execute on function public.get_patient_profile(uuid) from public, anon;
grant execute on function public.get_patient_profile(uuid) to authenticated;
