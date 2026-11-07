-- Issue #87: interactive administrator analytics charts.
--
-- Extends `admin_clinic_analytics` (issue #52, preserved output keys) with the
-- chart series the new administrator analytics panel renders:
--
--   * `charts.daily_volume`         — appointment counts per Cairo date by status.
--   * `charts.booked_value_daily`   — saved booking-time visit totals per date.
--   * `charts.doctor_performance`   — appointment/completed counts plus saved
--                                     booked value per doctor.
--   * `charts.service_booked_value` — saved per-service snapshot amounts demand.
--
-- Booked-value doctrine: every monetary amount labeled "booked" comes only
-- from the immutable appointment-time price snapshots of issue #85
-- (`appointments.total_price_egp`, `appointment_services.price_egp`). Editing
-- current catalog prices (`services.price_egp`, `doctor_services.price_egp`)
-- never rewrites these. Legacy appointments booked before #85 carry NULL
-- snapshots: they contribute 0 to booked sums and are reported explicitly as
-- unpriced counts instead of being re-quoted from the current catalog.
-- Actual collected revenue, expenses, and net stay sourced strictly from the
-- audited finance ledger (`clinic_finance_entries`) and keep the date-range-
-- only filter semantics, exactly as before.
--
-- Security doctrine unchanged: SECURITY DEFINER, fails closed on
-- `is_clinic_administrator()` before any statement, and stays revoked from
-- `public`/`anon` (receptionist and patient tokens cannot execute it).

create or replace function public.admin_clinic_analytics(
  p_from_date date,
  p_to_date date,
  p_doctor text default null,
  p_service text default null,
  p_status text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_total_appts int;
  v_unique_patients int;
  v_status_breakdown jsonb;
  v_doctor_visits jsonb;
  v_service_volumes jsonb;
  v_total_revenue numeric(12, 2);
  v_total_expenses numeric(12, 2);
  v_net_summary numeric(12, 2);
  v_daily_ledger jsonb;
  v_monthly_ledger jsonb;
  -- Issue #87 chart series.
  v_daily_volume jsonb;
  v_booked_daily jsonb;
  v_doctor_performance jsonb;
  v_service_booked_value jsonb;
  v_total_booked numeric(12, 2);
  v_unpriced_appointments int;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_from_date is null or p_to_date is null or p_from_date > p_to_date then
    return jsonb_build_object('ok', false, 'code', 'invalid_date_range');
  end if;

  -- 1. Appointment summaries
  select
    count(*),
    count(distinct coalesce(patient_record_id::text, phone)),
    jsonb_build_object(
      'confirmed', count(*) filter (where status = 'confirmed'),
      'completed', count(*) filter (where status = 'completed'),
      'cancelled', count(*) filter (where status = 'cancelled'),
      'pending', count(*) filter (where status = 'pending')
    )
    into v_total_appts, v_unique_patients, v_status_breakdown
    from public.appointments a
   where a.appointment_date between p_from_date and p_to_date
     and (p_doctor is null or a.doctor = p_doctor)
     and (p_status is null or a.status = p_status)
     and (
       p_service is null
       or exists (
         select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = p_service
       )
       or (
         not exists (select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id)
         and a.service = p_service
       )
     );

  -- 2. Completed visits per doctor
  select coalesce(jsonb_agg(doc_json order by (doc_json ->> 'completed_count')::int desc, doc_json ->> 'doctor_slug'), '[]'::jsonb)
    into v_doctor_visits
    from (
      select jsonb_build_object(
        'doctor_slug', d.slug,
        'doctor_name_ar', d.name_ar,
        'doctor_name_en', d.name_en,
        'completed_count', count(a.id)
      ) as doc_json
      from public.doctors d
      left join public.appointments a
        on a.doctor = d.slug
       and a.status = 'completed'
       and a.appointment_date between p_from_date and p_to_date
       and (p_doctor is null or a.doctor = p_doctor)
       and (
         p_service is null
         or exists (
           select 1 from public.appointment_services aps
            where aps.appointment_id = a.id and aps.service = p_service
         )
         or (
           not exists (select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id)
           and a.service = p_service
         )
       )
      where (p_doctor is null or d.slug = p_doctor)
      group by d.slug, d.name_ar, d.name_en
    ) doc_sub;

  -- 3. Requested service volumes from stored service items
  select coalesce(jsonb_agg(svc_json order by (svc_json ->> 'volume')::int desc, svc_json ->> 'service_slug'), '[]'::jsonb)
    into v_service_volumes
    from (
      select jsonb_build_object(
        'service_slug', s.slug,
        'service_name_ar', s.name_ar,
        'service_name_en', s.name_en,
        'volume', count(item.appointment_id)
      ) as svc_json
      from public.services s
      left join (
        -- Combine items from appointment_services and fallback to appointments.service
        select aps.appointment_id, aps.service as service_slug
          from public.appointment_services aps
          join public.appointments a on a.id = aps.appointment_id
         where a.appointment_date between p_from_date and p_to_date
           and (p_doctor is null or a.doctor = p_doctor)
           and (p_status is null or a.status = p_status)
        union all
        select a.id as appointment_id, a.service as service_slug
          from public.appointments a
         where a.appointment_date between p_from_date and p_to_date
           and (p_doctor is null or a.doctor = p_doctor)
           and (p_status is null or a.status = p_status)
           and not exists (
             select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id
           )
      ) item on item.service_slug = s.slug
      where (p_service is null or s.slug = p_service)
      group by s.slug, s.name_ar, s.name_en
    ) svc_sub;

  -- 4. Financial ledger summaries (strictly from audited clinic_finance_entries, never inferred)
  select
    coalesce(sum(amount) filter (where kind = 'revenue'), 0),
    coalesce(sum(amount) filter (where kind = 'expense'), 0)
    into v_total_revenue, v_total_expenses
    from public.clinic_finance_entries
   where entry_date between p_from_date and p_to_date;

  v_net_summary := v_total_revenue - v_total_expenses;

  -- Daily breakdown
  select coalesce(jsonb_agg(day_json order by day_json ->> 'date'), '[]'::jsonb)
    into v_daily_ledger
    from (
      select jsonb_build_object(
        'date', entry_date,
        'revenue', coalesce(sum(amount) filter (where kind = 'revenue'), 0),
        'expenses', coalesce(sum(amount) filter (where kind = 'expense'), 0),
        'net', coalesce(sum(amount) filter (where kind = 'revenue'), 0) - coalesce(sum(amount) filter (where kind = 'expense'), 0)
      ) as day_json
      from public.clinic_finance_entries
      where entry_date between p_from_date and p_to_date
      group by entry_date
    ) day_sub;

  -- Monthly breakdown
  select coalesce(jsonb_agg(mon_json order by mon_json ->> 'month'), '[]'::jsonb)
    into v_monthly_ledger
    from (
      select jsonb_build_object(
        'month', to_char(entry_date, 'YYYY-MM'),
        'revenue', coalesce(sum(amount) filter (where kind = 'revenue'), 0),
        'expenses', coalesce(sum(amount) filter (where kind = 'expense'), 0),
        'net', coalesce(sum(amount) filter (where kind = 'revenue'), 0) - coalesce(sum(amount) filter (where kind = 'expense'), 0)
      ) as mon_json
      from public.clinic_finance_entries
      where entry_date between p_from_date and p_to_date
      group by to_char(entry_date, 'YYYY-MM')
    ) mon_sub;

  -- 5. Issue #87: saved booked value totals (appointment-time snapshots only).
  select
    coalesce(sum(a.total_price_egp), 0),
    count(*) filter (where a.total_price_egp is null)
    into v_total_booked, v_unpriced_appointments
    from public.appointments a
   where a.appointment_date between p_from_date and p_to_date
     and (p_doctor is null or a.doctor = p_doctor)
     and (p_status is null or a.status = p_status)
     and (
       p_service is null
       or exists (
         select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = p_service
       )
       or (
         not exists (select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id)
         and a.service = p_service
       )
     );

  -- 6. Issue #87: daily appointment volume by status (chart series).
  select coalesce(jsonb_agg(day_vol order by day_vol ->> 'date'), '[]'::jsonb)
    into v_daily_volume
    from (
      select jsonb_build_object(
        'date', a.appointment_date,
        'total', count(*),
        'confirmed', count(*) filter (where a.status = 'confirmed'),
        'completed', count(*) filter (where a.status = 'completed'),
        'cancelled', count(*) filter (where a.status = 'cancelled'),
        'pending', count(*) filter (where a.status = 'pending')
      ) as day_vol
      from public.appointments a
     where a.appointment_date between p_from_date and p_to_date
       and (p_doctor is null or a.doctor = p_doctor)
       and (p_status is null or a.status = p_status)
       and (
         p_service is null
         or exists (
           select 1 from public.appointment_services aps
            where aps.appointment_id = a.id and aps.service = p_service
         )
         or (
           not exists (select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id)
           and a.service = p_service
         )
       )
      group by a.appointment_date
    ) day_vol_sub;

  -- 7. Issue #87: daily booked value from saved snapshots only.
  select coalesce(jsonb_agg(day_val order by day_val ->> 'date'), '[]'::jsonb)
    into v_booked_daily
    from (
      select jsonb_build_object(
        'date', a.appointment_date,
        'booked_total', coalesce(sum(a.total_price_egp), 0),
        'unpriced_visits', count(*) filter (where a.total_price_egp is null)
      ) as day_val
      from public.appointments a
     where a.appointment_date between p_from_date and p_to_date
       and (p_doctor is null or a.doctor = p_doctor)
       and (p_status is null or a.status = p_status)
       and (
         p_service is null
         or exists (
           select 1 from public.appointment_services aps
            where aps.appointment_id = a.id and aps.service = p_service
         )
         or (
           not exists (select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id)
           and a.service = p_service
         )
       )
      group by a.appointment_date
    ) day_val_sub;

  -- 8. Issue #87: doctor performance — appointment counts and saved booked
  -- value per doctor. Zero rows stay listed so charts show every doctor the
  -- same way the completed-visits list always has.
  select coalesce(jsonb_agg(doc order by (doc ->> 'booked_total')::numeric desc, doc ->> 'doctor_slug'), '[]'::jsonb)
    into v_doctor_performance
    from (
      select jsonb_build_object(
        'doctor_slug', d.slug,
        'doctor_name_ar', d.name_ar,
        'doctor_name_en', d.name_en,
        'appointment_count', count(a.id),
        'completed_count', count(a.id) filter (where a.status = 'completed'),
        'booked_total', coalesce(sum(a.total_price_egp), 0),
        'unpriced_count', count(*) filter (where a.id is not null and a.total_price_egp is null)
      ) as doc
      from public.doctors d
      left join public.appointments a
        on a.doctor = d.slug
       and a.appointment_date between p_from_date and p_to_date
       and (p_status is null or a.status = p_status)
       and (
         p_service is null
         or exists (
           select 1 from public.appointment_services aps
            where aps.appointment_id = a.id and aps.service = p_service
         )
         or (
           not exists (select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id)
           and a.service = p_service
         )
       )
      where (p_doctor is null or d.slug = p_doctor)
      group by d.slug, d.name_ar, d.name_en
    ) doc_sub;

  -- 9. Issue #87: saved booked value per service from the service-line
  -- snapshots. Legacy single-service rows have no snapshot price; they stay
  -- visible as unpriced items rather than being re-quoted from the catalog.
  select coalesce(jsonb_agg(svc_val order by (svc_val ->> 'booked_total')::numeric desc, svc_val ->> 'service_slug'), '[]'::jsonb)
    into v_service_booked_value
    from (
      select jsonb_build_object(
        'service_slug', s.slug,
        'service_name_ar', s.name_ar,
        'service_name_en', s.name_en,
        'item_count', count(item.appointment_id),
        'booked_total', coalesce(sum(item.price_egp), 0),
        'unpriced_items', count(*) filter (where item.price_egp is null)
      ) as svc_val
      from public.services s
      join (
        select aps.appointment_id, aps.service as service_slug, aps.price_egp
          from public.appointment_services aps
          join public.appointments a on a.id = aps.appointment_id
         where a.appointment_date between p_from_date and p_to_date
           and (p_doctor is null or a.doctor = p_doctor)
           and (p_status is null or a.status = p_status)
        union all
        select a.id as appointment_id, a.service as service_slug, null::numeric as price_egp
          from public.appointments a
         where a.appointment_date between p_from_date and p_to_date
           and (p_doctor is null or a.doctor = p_doctor)
           and (p_status is null or a.status = p_status)
           and not exists (
             select 1 from public.appointment_services aps2 where aps2.appointment_id = a.id
           )
      ) item on item.service_slug = s.slug
      where (p_service is null or s.slug = p_service)
      group by s.slug, s.name_ar, s.name_en
    ) svc_val_sub
   where (svc_val ->> 'item_count')::int > 0;

  return jsonb_build_object(
    'ok', true,
    'date_range', jsonb_build_object('from', p_from_date, 'to', p_to_date),
    'currency', 'EGP',
    'filters', jsonb_build_object(
      'doctor', p_doctor,
      'service', p_service,
      'status', p_status
    ),
    'summary', jsonb_build_object(
      'total_appointments', v_total_appts,
      'unique_patients', v_unique_patients,
      'status_breakdown', v_status_breakdown
    ),
    'completed_visits_per_doctor', v_doctor_visits,
    'service_volumes', v_service_volumes,
    'finance', jsonb_build_object(
      'currency', 'EGP',
      'total_revenue', v_total_revenue,
      'total_expenses', v_total_expenses,
      'net_income', v_net_summary,
      'daily_ledger', v_daily_ledger,
      'monthly_ledger', v_monthly_ledger,
      'filter_note', 'Finance metrics follow the date range only; doctor, service, and appointment status filters apply to appointment metrics.'
    ),
    'booked_value', jsonb_build_object(
      'currency', 'EGP',
      'total_booked', v_total_booked,
      'unpriced_appointments', v_unpriced_appointments,
      'note', 'Booked value is the saved appointment-time price snapshot (issue #85), captured at booking and never rewritten by catalog edits. It is not collected revenue: the ledger amounts below are recorded finance entries only.'
    ),
    'charts', jsonb_build_object(
      'daily_volume', v_daily_volume,
      'booked_value_daily', v_booked_daily,
      'doctor_performance', v_doctor_performance,
      'service_booked_value', v_service_booked_value,
      'filter_note', 'Appointment volume and booked value follow every selected filter; ledger revenue, expenses, and net follow the date range only.'
    )
  );
end;
$$;

revoke execute on function public.admin_clinic_analytics(date, date, text, text, text) from public, anon, authenticated;
grant execute on function public.admin_clinic_analytics(date, date, text, text, text) to authenticated;

comment on function public.admin_clinic_analytics(date, date, text, text, text) is
  'Administrator-only analytics plus chart series (issues #52, #87). Booked value reads the immutable appointment-time price snapshots of issue #85; ledger revenue/expenses/net stay sourced from clinic_finance_entries with date-range-only filters.';
