-- Issue #94: administrator KPI analytics tabs and a receptionist KPI strip.
--
-- Four additive pieces:
--
-- 1. `appointments.reschedule_count` — a plain integer counter, defaulting
--    to 0, incremented by BOTH reschedule paths (staff and patient
--    self-service), whose latest definitions are re-emitted verbatim below
--    with only that single addition.
--
-- 2. `public.admin_kpi_analytics(date, date, text, text, text)` — a new
--    administrator-only RPC mirroring the security shape of
--    `admin_clinic_analytics` (issue #87): SECURITY DEFINER with a
--    fail-closed `is_clinic_administrator()` check, revoked from
--    public/anon/authenticated and granted to authenticated. It returns the
--    server-computed KPI families the administrator analytics tabs render:
--
--      * attendance  — completed/missed visits over a RESOLVED denominator
--                      (completed visits plus cancellations whose visit date
--                      already passed). Cancellations on future dates are
--                      pre-visit cancellations: they never enter the
--                      attendance denominator and are reported as their own
--                      count. Every rate carries its exact denominator.
--      * retention   — new vs returning patients (durable patient identity
--                      follows the roster's composite key: the linked
--                      reusable record when present, else the booking phone,
--                      matching the reception dashboard), rebooking after an
--                      in-range completed anchor visit within fixed 30/90-day
--                      windows, and waitlist conversion for entries created
--                      in the range (doctor and service filters apply;
--                      status does not).
--      * utilization — minutes booked against the PUBLISHED windows the
--                      booking engine honors. A date-specific exception
--                      fully replaces the weekly windows on that date and a
--                      'closed' exception publishes zero; booked minutes sum
--                      the anchored, non-cancelled reservations (doctor and
--                      date scope only — a documented choice for #94).
--      * money       — the two sanctioned money families stay separated:
--                      appointment-time price snapshots (#85) for booked and
--                      average visit value, and the audited finance ledger
--                      (ADR-0005) for revenue/expenses/net, whose filters
--                      follow the date range only. Catalog edits after
--                      booking move nothing.
--      * operations  — average lead time over anchored rows, reschedule
--                      counts, busiest weekday/hour, and notification
--                      delivery outcomes.
--
-- 3. `reception_operational_dashboard` — re-emitted with the issue #88
--    definition verbatim plus an additive, non-financial `kpi_strip`
--    object (attendance pointers, pending confirmations, rescheduled
--    visits, retention anchors). Every pre-existing payload key is
--    preserved and the strip carries no money vocabulary of any kind.
--
-- 4. Grants/comments follow the #87/#88 shapes exactly.

-- ---------------------------------------------------------------------------
-- 1. The reschedule counter column
-- ---------------------------------------------------------------------------
alter table public.appointments
add column if not exists reschedule_count integer not null default 0
  check (reschedule_count >= 0);

comment on column public.appointments.reschedule_count is
  'Number of successful reschedules (staff or patient self-service); issue #94.';

-- ---------------------------------------------------------------------------
-- 2. `admin_kpi_analytics`
-- ---------------------------------------------------------------------------
create or replace function public.admin_kpi_analytics(
  p_from_date date default null,
  p_to_date date default null,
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
  v_doctor text := nullif(btrim(coalesce(p_doctor, '')), '');
  v_service text := nullif(btrim(coalesce(p_service, '')), '');
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_attendance jsonb;
  v_retention jsonb;
  v_utilization jsonb;
  v_money jsonb;
  v_operations jsonb;
  v_new_patients int;
  v_returning_patients int;
  v_anchor_count int;
  v_rebook_30 int;
  v_rebook_90 int;
  v_wl_created int;
  v_wl_booked int;
  v_wl_waiting int;
  v_snap_total float8;
  v_snap_priced int;
  v_snap_unpriced int;
  v_avg_sum float8;
  v_avg_count int;
  v_ledger_revenue float8;
  v_ledger_expenses float8;
  v_lead_total float8;
  v_lead_count int;
  v_resched_total int;
  v_resched_visits int;
  v_busiest_weekday jsonb;
  v_busiest_hour jsonb;
  v_note_pending int;
  v_note_sending int;
  v_note_sent int;
  v_note_cancelled int;
  v_note_failed int;
begin
  -- Fail closed: this seam belongs to the clinic administrator only (issue
  -- #87 boundary). The grant boundary below refuses non-authenticated
  -- callers outright, and this check re-verifies the role server-side on
  -- every call.
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_from_date is null or p_to_date is null or p_from_date > p_to_date then
    return jsonb_build_object('ok', false, 'code', 'invalid_date_range');
  end if;

  if v_status is not null
     and v_status not in ('pending', 'confirmed', 'cancelled', 'completed') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  -- =========================================================================
  -- Attendance: resolved denominator + pre-visit cancellations.
  -- =========================================================================
  with f as (
    select a.id, a.doctor, a.status, a.appointment_date
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or a.doctor = v_doctor)
      and (v_status is null or a.status = v_status)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = a.id
          )
          and a.service = v_service
        )
      )
  )
  select jsonb_build_object(
    'counts', jsonb_build_object(
      'pending', (count(*) filter (where f.status = 'pending'))::int,
      'confirmed', (count(*) filter (where f.status = 'confirmed'))::int,
      'cancelled', (count(*) filter (where f.status = 'cancelled'))::int,
      'completed', (count(*) filter (where f.status = 'completed'))::int
    ),
    'resolved_visits',
      (count(*) filter (where f.status = 'completed'
        or (f.status = 'cancelled' and f.appointment_date <= v_today)))::int,
    'pre_visit_cancellations',
      (count(*) filter (where f.status = 'cancelled'
        and f.appointment_date > v_today))::int,
    'no_show',
      (count(*) filter (where f.status = 'cancelled'
        and f.appointment_date <= v_today))::int,
    'attendance_rate',
      case when (count(*) filter (where f.status = 'completed'
               or (f.status = 'cancelled' and f.appointment_date <= v_today))) > 0
        then round(
          (count(*) filter (where f.status = 'completed'))::numeric
          / (count(*) filter (where f.status = 'completed'
            or (f.status = 'cancelled' and f.appointment_date <= v_today)))::numeric,
          4)::double precision
        else null end,
    'no_show_rate',
      case when (count(*) filter (where f.status = 'completed'
               or (f.status = 'cancelled' and f.appointment_date <= v_today))) > 0
        then round(
          (count(*) filter (where f.status = 'cancelled'
            and f.appointment_date <= v_today))::numeric
          / (count(*) filter (where f.status = 'completed'
            or (f.status = 'cancelled' and f.appointment_date <= v_today)))::numeric,
          4)::double precision
        else null end,
    'per_doctor', coalesce((
      select jsonb_agg(jsonb_build_object(
          'doctor_slug', p.doctor_slug,
          'doctor_name_ar', p.name_ar,
          'doctor_name_en', p.name_en,
          'completed', p.completed,
          'no_show', p.no_show,
          'resolved_visits', p.completed + p.no_show,
          'attendance_rate',
            case when p.completed + p.no_show > 0
              then round(p.completed::numeric
                / (p.completed + p.no_show)::numeric, 4)::double precision
              else null end
        ) order by p.doctor_slug)
      from (
        select d.slug as doctor_slug, d.name_ar, d.name_en,
          (count(f2.id) filter (where f2.status = 'completed'))::int as completed,
          (count(f2.id) filter (where f2.status = 'cancelled'
            and f2.appointment_date <= v_today))::int as no_show
        from public.doctors d
        join f f2 on f2.doctor = d.slug
        group by d.slug, d.name_ar, d.name_en
      ) p
    ), '[]'::jsonb)
  )
  into v_attendance
  from f;

  -- =========================================================================
  -- Retention: new/returning, rebooking anchors, waitlist conversion.
  -- =========================================================================
  with window_keys as (
    select distinct coalesce(f.patient_record_id::text, f.phone) as patient_key
    from public.appointments f
    where coalesce(f.patient_record_id::text, f.phone) is not null
      and f.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or f.doctor = v_doctor)
      and (v_status is null or f.status = v_status)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = f.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = f.id
          )
          and f.service = v_service
        )
      )
  ),
  first_ever as (
    -- The patient's first visit ever, over the full history (any status),
    -- so "returning" reflects real prior encounters.
    select coalesce(a.patient_record_id::text, a.phone) as patient_key,
           min(a.appointment_date) as first_date
    from public.appointments a
    where coalesce(a.patient_record_id::text, a.phone) is not null
    group by 1
  )
  select
    (select count(*)
      from window_keys wk
      join first_ever fe on fe.patient_key = wk.patient_key
      where fe.first_date between p_from_date and p_to_date)::int,
    (select count(*)
      from window_keys wk
      join first_ever fe on fe.patient_key = wk.patient_key
      where fe.first_date < p_from_date)::int
  into v_new_patients, v_returning_patients;

  with anchor as (
    select distinct coalesce(f.patient_record_id::text, f.phone) as patient_key,
           f.appointment_date as anchor_date
    from public.appointments f
    where f.status = 'completed'
      and coalesce(f.patient_record_id::text, f.phone) is not null
      and f.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or f.doctor = v_doctor)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = f.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = f.id
          )
          and f.service = v_service
        )
      )
  )
  select
    (select count(distinct an.patient_key) from anchor an)::int,
    (select count(distinct an.patient_key)
      from anchor an
      where exists (
        select 1 from public.appointments a2
        where a2.status = 'completed'
          and coalesce(a2.patient_record_id::text, a2.phone) = an.patient_key
          and exists (
            select 1 from anchor b
            where b.patient_key = an.patient_key
              and a2.appointment_date > b.anchor_date
              and a2.appointment_date <= b.anchor_date + 30
          )
      ))::int,
    (select count(distinct an.patient_key)
      from anchor an
      where exists (
        select 1 from public.appointments a2
        where a2.status = 'completed'
          and coalesce(a2.patient_record_id::text, a2.phone) = an.patient_key
          and exists (
            select 1 from anchor b
            where b.patient_key = an.patient_key
              and a2.appointment_date > b.anchor_date
              and a2.appointment_date <= b.anchor_date + 90
          )
      ))::int
  into v_anchor_count, v_rebook_30, v_rebook_90;

  -- Waitlist conversion: entries CREATED in the range (Cairo clock) are the
  -- denominator; doctor and service filters apply, status does not.
  select
    (count(*))::int,
    (count(*) filter (where w.status = 'booked'))::int,
    (count(*) filter (where w.status = 'waiting'))::int
  into v_wl_created, v_wl_booked, v_wl_waiting
  from public.waitlist_requests w
  where (w.created_at at time zone 'Africa/Cairo')::date
          between p_from_date and p_to_date
    and (v_doctor is null or w.doctor_slug = v_doctor)
    and (v_service is null or v_service = any (w.services));

  v_retention := jsonb_build_object(
    'new_patients', coalesce(v_new_patients, 0),
    'returning_patients', coalesce(v_returning_patients, 0),
    'rebooking_anchors', coalesce(v_anchor_count, 0),
    'rebooked_30', coalesce(v_rebook_30, 0),
    'rebooked_90', coalesce(v_rebook_90, 0),
    'waitlist_created', coalesce(v_wl_created, 0),
    'waitlist_booked', coalesce(v_wl_booked, 0),
    'waitlist_waiting', coalesce(v_wl_waiting, 0),
    'waitlist_conversion_rate',
      case when coalesce(v_wl_created, 0) > 0
        then round(v_wl_booked::numeric / v_wl_created::numeric, 4)::double precision
        else null end
  );

  -- =========================================================================
  -- Utilization: published windows (exceptions replace weekly hours) vs
  -- booked minutes of anchored, non-cancelled reservations.
  -- =========================================================================
  with days as (
    select d::date as day, extract(dow from d)::int as dow
    from generate_series(
      p_from_date::timestamp, p_to_date::timestamp, interval '1 day'
    ) as d
  ),
  doc_days as (
    select
      d.slug as doctor_slug,
      d.name_ar,
      d.name_en,
      dd.day,
      dd.dow,
      ex.kind as ex_kind,
      ex.starts_at_local as ex_starts,
      ex.ends_at_local as ex_ends
    from public.doctors d
    cross join days dd
    left join public.schedule_exceptions ex
      on ex.doctor_slug = d.slug and ex.exception_date = dd.day
    where (v_doctor is null or d.slug = v_doctor)
  ),
  windows as (
    select
      dd.doctor_slug, dd.name_ar, dd.name_en, dd.day,
      (dd.ex_kind = 'closed') as closed,
      case
        when dd.ex_kind = 'hours' then
          greatest(0, extract(epoch from (dd.ex_ends - dd.ex_starts)) / 60.0)::float8
        when dd.ex_kind = 'closed' then 0::float8
        else
          coalesce((
            select sum(extract(epoch from (w.ends_at_local - w.starts_at_local)) / 60.0)
            from public.doctor_weekly_hours w
            where w.doctor_slug = dd.doctor_slug and w.weekday = dd.dow
          ), 0)::float8
      end as published_minutes
    from doc_days dd
  ),
  booked as (
    select a.doctor as doctor_slug, a.appointment_date as day,
           sum(extract(epoch from (a.ends_at - a.starts_at)) / 60.0)::float8 as minutes
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or a.doctor = v_doctor)
      and a.status <> 'cancelled'
      and a.starts_at is not null
      and a.ends_at is not null
    group by 1, 2
  )
  select jsonb_build_object(
    'published_minutes', coalesce(sum(w.published_minutes), 0)::int,
    'booked_minutes', coalesce(sum(b.minutes), 0)::float8,
    'closed_days', (count(*) filter (where w.closed))::int,
    'utilization_rate',
      case when coalesce(sum(w.published_minutes), 0) > 0
        then round(coalesce(sum(b.minutes), 0)::numeric
          / sum(w.published_minutes)::numeric, 4)::double precision
        else null end,
    'per_doctor', coalesce((
      select jsonb_agg(jsonb_build_object(
          'doctor_slug', p.slug,
          'doctor_name_ar', p.name_ar,
          'doctor_name_en', p.name_en,
          'published_minutes', p.published,
          'booked_minutes', p.booked,
          'utilization_rate',
            case when p.published > 0
              then round(p.booked::numeric / p.published::numeric, 4)::double precision
              else null end
        ) order by p.slug)
      from (
        select w.doctor_slug as slug, w.name_ar, w.name_en,
               sum(w.published_minutes)::float8 as published,
               sum(coalesce(b.minutes, 0))::float8 as booked
        from windows w
        left join booked b on b.day = w.day and b.doctor_slug = w.doctor_slug
        group by w.doctor_slug, w.name_ar, w.name_en
      ) p
    ), '[]'::jsonb)
  )
  into v_utilization
  from windows w
  left join booked b on b.day = w.day and b.doctor_slug = w.doctor_slug;

  -- =========================================================================
  -- Money: snapshot family (issue #85) + ledger family (ADR-0005), never
  -- mixed. Snapshots follow every selected filter; ledger date range only.
  -- =========================================================================
  with f as (
    select a.total_price_egp, a.status
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or a.doctor = v_doctor)
      and (v_status is null or a.status = v_status)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = a.id
          )
          and a.service = v_service
        )
      )
  )
  select
    coalesce(sum(f.total_price_egp), 0)::float8,
    (count(*) filter (where f.total_price_egp is not null))::int,
    (count(*) filter (where f.total_price_egp is null))::int,
    coalesce(sum(f.total_price_egp) filter (
      where f.status = 'completed' and f.total_price_egp is not null), 0)::float8,
    (count(*) filter (where f.status = 'completed'
      and f.total_price_egp is not null))::int
  into v_snap_total, v_snap_priced, v_snap_unpriced, v_avg_sum, v_avg_count
  from f;

  select
    coalesce(sum(case when l.kind = 'revenue' then l.amount end), 0)::float8,
    coalesce(sum(case when l.kind = 'expense' then l.amount end), 0)::float8
  into v_ledger_revenue, v_ledger_expenses
  from public.clinic_finance_entries l
  where l.entry_date between p_from_date and p_to_date;

  v_money := jsonb_build_object(
    'snapshots', jsonb_build_object(
      'booked_total', coalesce(v_snap_total, 0),
      'priced_appointments', coalesce(v_snap_priced, 0),
      'unpriced_appointments', coalesce(v_snap_unpriced, 0),
      'avg_visit_sum_egp', coalesce(v_avg_sum, 0),
      'avg_visit_count', coalesce(v_avg_count, 0),
      'avg_visit_value_egp',
        case when coalesce(v_avg_count, 0) > 0
          then round(v_avg_sum::numeric / v_avg_count::numeric, 2)::double precision
          else null end
    ),
    'ledger', jsonb_build_object(
      'revenue', coalesce(v_ledger_revenue, 0),
      'expenses', coalesce(v_ledger_expenses, 0),
      'net', coalesce(v_ledger_revenue, 0) - coalesce(v_ledger_expenses, 0),
      'filter_note', case
        when v_doctor is not null or v_service is not null or v_status is not null
          then 'Ledger revenue, expenses, and net follow the date range only; doctor, service, and status filters apply to appointment metrics.'
        else null end
    )
  );

  -- =========================================================================
  -- Operations: lead time, reschedules, busiest slots, notifications.
  -- =========================================================================
  with f as (
    select a.id, a.starts_at, a.created_at, a.appointment_date, a.reschedule_count
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or a.doctor = v_doctor)
      and (v_status is null or a.status = v_status)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = a.id
          )
          and a.service = v_service
        )
      )
  )
  select
    coalesce(sum(
      case when f.starts_at is not null and f.created_at is not null
        then extract(epoch from (f.starts_at - f.created_at)) / 60.0 end
    ), 0)::float8,
    (count(*) filter (where f.starts_at is not null
      and f.created_at is not null))::int,
    coalesce(sum(f.reschedule_count), 0)::int,
    (count(*) filter (where f.reschedule_count > 0))::int,
    coalesce((
      select jsonb_build_object('weekday', bw.day_of_week, 'count', bw.cnt)
      from (
        select extract(dow from f2.appointment_date)::int as day_of_week,
               count(*)::int as cnt
        from f f2
        where f2.appointment_date is not null
        group by 1
        order by cnt desc, day_of_week asc
        limit 1
      ) bw
    ), null::jsonb),
    coalesce((
      select jsonb_build_object('hour', bh.hour_of_day, 'count', bh.cnt)
      from (
        select extract(hour from (f2.starts_at at time zone 'Africa/Cairo'))::int
                 as hour_of_day,
               count(*)::int as cnt
        from f f2
        where f2.starts_at is not null
        group by 1
        order by cnt desc, hour_of_day asc
        limit 1
      ) bh
    ), null::jsonb)
  into v_lead_total, v_lead_count, v_resched_total, v_resched_visits,
       v_busiest_weekday, v_busiest_hour
  from f;

  with f as (
    select a.id
    from public.appointments a
    where a.appointment_date between p_from_date and p_to_date
      and (v_doctor is null or a.doctor = v_doctor)
      and (v_status is null or a.status = v_status)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = a.id
          )
          and a.service = v_service
        )
      )
  )
  select
    (count(*) filter (where n.status = 'pending'))::int,
    (count(*) filter (where n.status = 'sending'))::int,
    (count(*) filter (where n.status = 'sent'))::int,
    (count(*) filter (where n.status = 'cancelled'))::int,
    (count(*) filter (where n.status = 'failed'))::int
  into v_note_pending, v_note_sending, v_note_sent, v_note_cancelled, v_note_failed
  from f
  join public.appointment_notifications n on n.appointment_id = f.id;

  v_operations := jsonb_build_object(
    'lead', jsonb_build_object(
      'minutes_total', coalesce(v_lead_total, 0),
      'count', coalesce(v_lead_count, 0),
      'avg_lead_days',
        case when coalesce(v_lead_count, 0) > 0
          then round(v_lead_total::numeric / v_lead_count::numeric / 1440.0, 2)::double precision
          else null end
    ),
    'reschedule', jsonb_build_object(
      'count', coalesce(v_resched_total, 0),
      'visits', coalesce(v_resched_visits, 0)
    ),
    'busiest_weekday', v_busiest_weekday,
    'busiest_hour', v_busiest_hour,
    'notifications', jsonb_build_object(
      'pending', coalesce(v_note_pending, 0),
      'sending', coalesce(v_note_sending, 0),
      'sent', coalesce(v_note_sent, 0),
      'cancelled', coalesce(v_note_cancelled, 0),
      'failed', coalesce(v_note_failed, 0)
    )
  );

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'date_range', jsonb_build_object('from', p_from_date, 'to', p_to_date),
    'currency', 'EGP',
    'filters', jsonb_build_object(
      'doctor', v_doctor,
      'service', v_service,
      'status', v_status
    ),
    'kpis', jsonb_build_object(
      'attendance', v_attendance,
      'retention', v_retention,
      'utilization', v_utilization,
      'money', v_money,
      'operations', v_operations
    )
  );
end;
$$;

revoke execute on function public.admin_kpi_analytics(date, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.admin_kpi_analytics(date, date, text, text, text)
  to authenticated;

comment on function public.admin_kpi_analytics(date, date, text, text, text) is
  'Administrator-only KPI families for the analytics tabs (issue #94). Attendance uses the resolved denominator (completed plus past-date cancellations); money splits appointment-time price snapshots (#85) from the audited ledger with date-range-only filters; utilization reads the published windows the booking engine honors.';

-- ---------------------------------------------------------------------------
-- 3. Reschedule paths: verbatim latest definitions + the single increment.
-- ---------------------------------------------------------------------------

-- staff_reschedule — latest body from 20261106140000_doctor_service_pricing.
create or replace function public.staff_reschedule(
  p_id uuid,
  p_start timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_appointment public.appointments%rowtype;
  v_services text[];
  v_validation jsonb;
  v_duration int;
  v_buffer int;
  v_ends_at timestamptz;
  v_local_cairo timestamp;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  select * into v_appointment from public.appointments where id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_appointment.status not in ('confirmed', 'pending', 'cancelled') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;

  select coalesce(array_agg(i.service order by i.position, i.service), array[]::text[])
    into v_services
    from public.appointment_services i
   where i.appointment_id = p_id;
  if coalesce(array_length(v_services, 1), 0) = 0 and v_appointment.service is not null then
    v_services := array[v_appointment.service];
  end if;

  perform 1 from public.doctors where slug = v_appointment.doctor and is_active for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  v_validation := public.staff_validate_appointment_slot(
    v_appointment.doctor,
    v_services,
    p_start,
    p_id
  );
  if not coalesce((v_validation ->> 'ok')::boolean, false) then
    return jsonb_build_object('ok', false, 'code', v_validation ->> 'code');
  end if;

  v_duration := (v_validation ->> 'duration_minutes')::int;
  v_buffer := (v_validation ->> 'buffer_minutes')::int;
  v_ends_at := (v_validation ->> 'ends_at')::timestamptz;
  v_local_cairo := p_start at time zone 'Africa/Cairo';

  begin
    update public.appointments
       set starts_at = p_start,
           ends_at = v_ends_at,
           duration_minutes = v_duration,
           buffer_minutes = v_buffer,
           appointment_date = v_local_cairo::date,
           appointment_time = to_char(v_local_cairo, 'HH12:MI AM'),
           status = 'confirmed',
           reschedule_count = coalesce(reschedule_count, 0) + 1
     where id = p_id;
  exception when exclusion_violation then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  if coalesce(array_length(v_services, 1), 0) > 0 then
    -- No catalog lock needed (issue #85): the preserve variant carries the
    -- committed snapshots verbatim and reads no effective prices.
    perform public.stamp_appointment_services(p_id, v_services, false);
  end if;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.staff_reschedule(uuid, timestamptz) from public, anon;
grant execute on function public.staff_reschedule(uuid, timestamptz) to authenticated;

-- self_service_reschedule — latest body from 20261101120000_patient_cancellation_cutoff.
create or replace function public.self_service_reschedule(
  p_token text,
  p_start timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_id uuid;
  v_doctor text;
  v_service text;
  v_status text;
  v_old_starts_at timestamptz;
  v_duration int;
  v_buffer int;
  v_total_duration int;
  v_ends_at timestamptz;
  v_local_cairo timestamp;
  v_local_date date;
  v_local_time time;
  v_dow int;
  v_exception_kind text;
  v_within_hours boolean := false;
begin
  v_hash := encode(extensions.digest(btrim(coalesce(p_token, '')), 'sha256'), 'hex');

  select a.id, a.doctor, a.service, a.status, a.starts_at, a.duration_minutes, a.buffer_minutes
    into v_id, v_doctor, v_service, v_status, v_old_starts_at, v_duration, v_buffer
    from public.appointments a
    join public.appointment_access_tokens t on t.appointment_id = a.id
   where t.token_hash = v_hash;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if v_status != 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  -- Issue #33 keeps rescheduling open until the visit itself starts: the
  -- three-hour cancellation cutoff must NOT apply here. A started/past
  -- appointment can no longer be moved by the patient link, and an
  -- unanchored appointment (no starts_at) cannot prove the window, so it
  -- fails closed too (staff assistance is the only path for those rows).
  if v_old_starts_at is null or v_old_starts_at <= now() then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;

  -- No assumed duration/buffer: only rows anchored with explicit values can
  -- be moved (never shrink a reservation by inventing a default).
  if v_duration is null or v_duration <= 0 or v_buffer is null or v_buffer < 0 then
    return jsonb_build_object('ok', false, 'code', 'not_configured');
  end if;

  -- Serialize concurrent changes for the same doctor (patient and staff
  -- reschedules/bookings share this lock): the new interval is reserved
  -- against the exclusion constraint while the old interval is only released
  -- by this same atomic UPDATE, so no other confirmed visit can take either
  -- slot in between.
  perform 1 from public.doctors where slug = v_doctor for update;

  -- Re-verify under the appointment row lock: a commit that happened while
  -- this call was waiting (staff panel change, or a racing patient cancel)
  -- must not be overwritten — a cancelled/completed visit is never moved,
  -- and a visit that started during the wait respects the same boundary.
  select status, starts_at
    into v_status, v_old_starts_at
    from public.appointments a
   where a.id = v_id
     for update of a;

  if v_status != 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;
  if v_old_starts_at is null or v_old_starts_at <= now() then
    return jsonb_build_object('ok', false, 'code', 'cutoff');
  end if;

  if p_start < now() + interval '2 hours' then
    return jsonb_build_object('ok', false, 'code', 'too_soon');
  end if;
  if p_start > now() + interval '30 days' then
    return jsonb_build_object('ok', false, 'code', 'out_of_range');
  end if;

  v_local_cairo := p_start at time zone 'Africa/Cairo';
  v_local_date := v_local_cairo::date;
  v_local_time := v_local_cairo::time;

  if extract(second from v_local_time)::int != 0 or
     (extract(minute from v_local_time)::int % 15) != 0 then
    return jsonb_build_object('ok', false, 'code', 'misaligned');
  end if;

  v_total_duration := v_duration + v_buffer;
  v_ends_at := p_start + (v_total_duration * interval '1 minute');

  v_dow := extract(dow from v_local_date)::int;
  select kind into v_exception_kind
    from public.schedule_exceptions
   where doctor_slug = v_doctor and exception_date = v_local_date
   limit 1;

  if v_exception_kind = 'closed' then
    return jsonb_build_object('ok', false, 'code', 'closed');
  elsif v_exception_kind = 'hours' then
    select exists (
      select 1 from public.schedule_exceptions
       where doctor_slug = v_doctor
         and exception_date = v_local_date
         and kind = 'hours'
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  else
    select exists (
      select 1 from public.doctor_weekly_hours
       where doctor_slug = v_doctor
         and weekday = v_dow
         and starts_at_local <= v_local_time
         and ends_at_local >= (v_local_time + (v_total_duration * interval '1 minute'))
    ) into v_within_hours;
  end if;

  if not v_within_hours then
    return jsonb_build_object('ok', false, 'code', 'outside_hours');
  end if;

  if exists (
    select 1 from public.appointments
     where doctor = v_doctor
       and id != v_id
       and status in ('confirmed', 'pending')
       and starts_at is not null
       and ends_at is not null
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, v_ends_at, '[)')
  ) then
    return jsonb_build_object('ok', false, 'code', 'conflict');
  end if;

  -- Status guarded at write time: a visit that stopped being confirmed
  -- between validation and reservation is left untouched, and the patient
  -- gets the standard retired-state error instead of a ghost move.
  begin
    update public.appointments
       set starts_at = p_start,
           appointment_date = v_local_date,
           appointment_time = to_char(v_local_cairo, 'HH12:MI AM'),
           reschedule_count = coalesce(reschedule_count, 0) + 1
     where id = v_id
       and status = 'confirmed';
    if not found then
      return jsonb_build_object('ok', false, 'code', 'unavailable');
    end if;
  exception
    when exclusion_violation then
      return jsonb_build_object('ok', false, 'code', 'conflict');
  end;

  return jsonb_build_object('ok', true, 'code', null);
end;
$$;
revoke execute on function public.self_service_reschedule(text, timestamptz) from public;
grant execute on function public.self_service_reschedule(text, timestamptz) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. reception_operational_dashboard: issue #88 definition verbatim plus the
--    additive, non-financial `kpi_strip`.
-- ---------------------------------------------------------------------------
create or replace function public.reception_operational_dashboard(
  p_date_from date default null,
  p_date_to date default null,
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
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_doctor text := nullif(btrim(coalesce(p_doctor, '')), '');
  v_service text := nullif(btrim(coalesce(p_service, '')), '');
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
  v_from date;
  v_to date;
  v_denied jsonb := jsonb_build_object(
    'ok', false,
    'code', 'forbidden',
    'date_range', jsonb_build_object('from', null::date, 'to', null::date),
    'cairo_today', v_today,
    'filters', jsonb_build_object('doctor', v_doctor, 'service', v_service, 'status', v_status),
    'summary', jsonb_build_object(
      'total_appointments', 0,
      'today', 0,
      'upcoming', 0,
      'unique_patients', 0,
      'status_breakdown', jsonb_build_object(
        'pending', 0, 'confirmed', 0, 'cancelled', 0, 'completed', 0
      )
    ),
    'doctor_workload', '[]'::jsonb,
    'patient_activity', jsonb_build_object(
      'new_patients', 0,
      'returning_patients', 0,
      'per_day', '[]'::jsonb
    ),
    'kpi_strip', jsonb_build_object(
      'attendance', jsonb_build_object(
        'completed', 0,
        'resolved_visits', 0,
        'visits_requiring_followup', 0,
        'pre_visit_cancellations', 0
      ),
      'scheduling', jsonb_build_object(
        'pending_confirmations', 0,
        'rescheduled_visits', 0
      ),
      'retention', jsonb_build_object(
        'rebooking_anchors', 0,
        'rebooked_30', 0
      )
    )
  );
  v_total bigint;
  v_today_count bigint;
  v_upcoming_count bigint;
  v_unique_patients bigint;
  v_status_breakdown jsonb;
  v_doctor_workload jsonb;
  v_new_patients bigint;
  v_returning_patients bigint;
  v_activity_per_day jsonb;
  v_kpi_strip jsonb;
begin
  -- Staff-only operational seam: the receptionist and the administrator
  -- share it; anonymous callers and unauthenticated tokens never read it.
  if not public.is_staff() then
    return v_denied;
  end if;

  -- Default window: Cairo today through the next seven Cairo days, matching
  -- the operational "today + upcoming" horizon. An inverted or oversized
  -- range is refused, not silently clamped.
  v_from := coalesce(p_date_from, v_today);
  v_to := coalesce(p_date_to, v_today + 7);

  if v_from > v_to or v_to > v_from + 365 then
    return v_denied || jsonb_build_object('code', 'invalid_date_range');
  end if;

  if v_status is not null
     and v_status not in ('pending', 'confirmed', 'cancelled', 'completed') then
    return v_denied || jsonb_build_object('code', 'invalid_status');
  end if;

  with filtered as (
    select
      a.id,
      a.doctor,
      a.status,
      a.appointment_date,
      a.reschedule_count,
      -- Patient identity follows the roster's composite key: the linked
      -- reusable record when present, the booking phone for legacy rows.
      -- The dashboard consumes this key only server-side; callers receive
      -- aggregate counts, never the key values.
      coalesce(a.patient_record_id::text, a.phone) as patient_key
    from public.appointments a
    where a.appointment_date between v_from and v_to
      and (v_doctor is null or a.doctor = v_doctor)
      and (v_status is null or a.status = v_status)
      and (
        v_service is null
        or exists (
          select 1 from public.appointment_services aps
          where aps.appointment_id = a.id and aps.service = v_service
        )
        or (
          not exists (
            select 1 from public.appointment_services aps2
            where aps2.appointment_id = a.id
          )
          and a.service = v_service
        )
      )
  ),
  day_visits as (
    -- One patient counted once per day regardless of how many visits that
    -- day carries (issue #47 multi-service bookings stay one activity).
    select distinct appointment_date, patient_key
    from filtered
    where patient_key is not null
  ),
  first_ever as (
    -- The patient's first appointment ever, over the full history — not
    -- just the filtered window — so "returning" reflects real prior visits.
    select coalesce(a.patient_record_id::text, a.phone) as patient_key,
           min(a.appointment_date) as first_date
    from public.appointments a
    where a.patient_record_id is not null or a.phone is not null
    group by 1
  )
  select
    (select count(*) from filtered),
    (select count(*) from filtered where appointment_date = v_today),
    (select count(*) from filtered
      where appointment_date >= v_today
        and status in ('pending', 'confirmed')),
    (select count(distinct patient_key) from filtered),
    jsonb_build_object(
      'pending', (select count(*) from filtered where status = 'pending'),
      'confirmed', (select count(*) from filtered where status = 'confirmed'),
      'cancelled', (select count(*) from filtered where status = 'cancelled'),
      'completed', (select count(*) from filtered where status = 'completed')
    ),
    (
      select coalesce(jsonb_agg(w order by (w ->> 'total')::int desc, w ->> 'doctor_slug'), '[]'::jsonb)
      from (
        select jsonb_build_object(
          'doctor_slug', d.slug,
          'doctor_name_ar', d.name_ar,
          'doctor_name_en', d.name_en,
          'total', count(v.id),
          'confirmed', count(v.id) filter (where v.status = 'confirmed'),
          'completed', count(v.id) filter (where v.status = 'completed')
        ) as w
        from public.doctors d
        join filtered v on v.doctor = d.slug
        where (v_doctor is null or d.slug = v_doctor)
        group by d.slug, d.name_ar, d.name_en
      ) doc_sub
    ),
    (
      select count(*)
      from day_visits dv
      left join first_ever fe on fe.patient_key = dv.patient_key
      where fe.first_date = dv.appointment_date
    ),
    (
      -- A patient whose first-ever visit is NOT this day (including the
      -- impossible-to-match safety case) counts as returning.
      select count(*)
      from day_visits dv
      left join first_ever fe on fe.patient_key = dv.patient_key
      where coalesce(fe.first_date, dv.appointment_date - 1) <> dv.appointment_date
    ),
    (
      select coalesce(jsonb_agg(d order by d ->> 'date'), '[]'::jsonb)
      from (
        select jsonb_build_object(
          'date', dv.appointment_date,
          'new_patients', count(*) filter (where fe.first_date = dv.appointment_date),
          'returning_patients', count(*) filter (where coalesce(fe.first_date, dv.appointment_date - 1) <> dv.appointment_date)
        ) as d
        from day_visits dv
        left join first_ever fe on fe.patient_key = dv.patient_key
        group by dv.appointment_date
      ) act_sub
    ),
    (
      -- Issue #94: the non-financial KPI strip. Attendance pointers keep the
      -- resolved-denominator semantics of the administrator KPI seam; the
      -- retention anchors scan completed visits beyond the filtered window
      -- for later rebookings. No monetary fields exist anywhere in here.
      jsonb_build_object(
        'attendance', jsonb_build_object(
          'completed', (select count(*) from filtered where status = 'completed'),
          'resolved_visits', (select count(*) from filtered
            where status = 'completed'
              or (status = 'cancelled' and appointment_date <= v_today)),
          'visits_requiring_followup', (select count(*) from filtered
            where status = 'cancelled' and appointment_date <= v_today),
          'pre_visit_cancellations', (select count(*) from filtered
            where status = 'cancelled' and appointment_date > v_today)
        ),
        'scheduling', jsonb_build_object(
          'pending_confirmations', (select count(*) from filtered
            where status = 'pending'),
          'rescheduled_visits', (select count(*) from filtered
            where reschedule_count > 0)
        ),
        'retention', jsonb_build_object(
          'rebooking_anchors', (select count(distinct patient_key) from filtered
            where status = 'completed' and patient_key is not null),
          'rebooked_30', (select count(distinct f.patient_key) from filtered f
            where f.status = 'completed' and f.patient_key is not null
              and exists (
                select 1 from public.appointments a2
                where a2.status = 'completed'
                  and coalesce(a2.patient_record_id::text, a2.phone) = f.patient_key
                  and a2.appointment_date > f.appointment_date
                  and a2.appointment_date <= f.appointment_date + 30
              ))
        )
      )
    )
  into
    v_total,
    v_today_count,
    v_upcoming_count,
    v_unique_patients,
    v_status_breakdown,
    v_doctor_workload,
    v_new_patients,
    v_returning_patients,
    v_activity_per_day,
    v_kpi_strip;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'date_range', jsonb_build_object('from', v_from, 'to', v_to),
    'cairo_today', v_today,
    'filters', jsonb_build_object('doctor', v_doctor, 'service', v_service, 'status', v_status),
    'summary', jsonb_build_object(
      'total_appointments', v_total,
      'today', v_today_count,
      'upcoming', v_upcoming_count,
      'unique_patients', v_unique_patients,
      'status_breakdown', coalesce(v_status_breakdown, jsonb_build_object())
    ),
    'doctor_workload', v_doctor_workload,
    'patient_activity', jsonb_build_object(
      'new_patients', v_new_patients,
      'returning_patients', v_returning_patients,
      'per_day', v_activity_per_day
    ),
    'kpi_strip', v_kpi_strip
  );
end;
$$;

comment on function public.reception_operational_dashboard(date, date, text, text, text) is
  'Staff-only aggregate operational dashboard (issues #88, #94). Aggregates only; the additive kpi_strip carries non-financial attendance/scheduling/retention pointers, no finance, ledger, or admin analytics data and no patient contact columns.';

-- Anonymous callers and direct table readers never reach the seam: EXECUTE
-- belongs to authenticated staff sessions and the internal gate re-verifies
-- `is_staff()` on every call (defense in depth, matching the roster RPC).
revoke execute on function public.reception_operational_dashboard(date, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.reception_operational_dashboard(date, date, text, text, text)
  to authenticated;
