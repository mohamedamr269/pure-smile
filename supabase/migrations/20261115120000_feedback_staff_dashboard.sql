-- Staff feedback dashboard (issue #164; parent spec #156).
--
-- The staff panel's feedback tab reads ONLY through this aggregate-only
-- SECURITY DEFINER RPC. The raw `feedback_submissions` and
-- `feedback_analysis` tables stay deny-all (no policies, every grant
-- revoked) even for staff sessions: the RPC computes every metric
-- server-side and hands the browser aggregates and the recent-negative
-- list — never the raw tables.
--
-- Response shape (mirrors `reception_operational_dashboard`, issue #88):
--   { ok, code, date_range, cairo_today, filters,
--     overview:    { total_submissions, average_rating, analyzed,
--                    satisfaction_rate, contact_request_rate },
--     per_doctor:  [ { doctor_slug, doctor_name_ar, doctor_name_en,
--                      submissions, average_rating,
--                      satisfaction: {positive, neutral, negative},
--                      top_categories: [ {category, count} ] } ],
--     per_service: [ same, keyed by service ],
--     issues:      { category_counts: [ {category, count} ],
--                    severity_breakdown: {none..critical},
--                    trend: [ {day, submissions, negative} ] },
--     recent_negative: [ { feedback_code, created_at, visit_date,
--                          patient_name, patient_phone, contact_requested,
--                          overall_rating, severity, issue_summary } ] }
--
-- Semantics:
--   * the period filters on the VISIT date (the clinic investigates
--     visits); the default window is the last 30 Cairo days through
--     today; an inverted or oversized range is refused, not clamped;
--   * `satisfaction_rate` is the share of ANALYZED rows whose analysis
--     label is `positive` (null when nothing is analyzed yet);
--   * `contact_request_rate` is the share of rows that asked for contact
--     (null when there are no rows);
--   * "negative feedback" = analysis label `negative`, or an unanalyzed
--     row whose overall rating is 1-2 (the patient already said it went
--     badly; analysis may still be in flight);
--   * filters (date range, service, doctor, rating, satisfaction label)
--     combine server-side and apply to EVERY tab;
--   * non-staff callers receive the zeroed `forbidden` verdict — the
--     EXECUTE grant belongs to authenticated sessions and `is_staff()`
--     is re-verified on every call (defense in depth).

create or replace function public.feedback_dashboard(
  p_date_from date default null,
  p_date_to date default null,
  p_service text default null,
  p_doctor text default null,
  p_rating int default null,
  p_label text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $dashboard$
declare
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_from date;
  v_to date;
  v_service text := nullif(btrim(coalesce(p_service, '')), '');
  v_doctor text := nullif(btrim(coalesce(p_doctor, '')), '');
  v_rating int := p_rating;
  v_label text := nullif(btrim(coalesce(p_label, '')), '');

  v_denied jsonb;
  v_overview jsonb;
  v_per_doctor jsonb;
  v_per_service jsonb;
  v_issues jsonb;
  v_recent_negative jsonb;
begin
  v_denied := jsonb_build_object(
    'ok', false,
    'code', 'forbidden',
    'date_range', jsonb_build_object('from', null::date, 'to', null::date),
    'cairo_today', v_today,
    'filters', jsonb_build_object('service', v_service, 'doctor', v_doctor,
      'rating', v_rating, 'label', v_label),
    'overview', jsonb_build_object(
      'total_submissions', 0, 'average_rating', null::numeric,
      'analyzed', 0, 'satisfaction_rate', null::numeric,
      'contact_request_rate', null::numeric),
    'per_doctor', '[]'::jsonb,
    'per_service', '[]'::jsonb,
    'issues', jsonb_build_object(
      'category_counts', '[]'::jsonb,
      'severity_breakdown', jsonb_build_object(
        'none', 0, 'low', 0, 'medium', 0, 'high', 0, 'critical', 0),
      'trend', '[]'::jsonb),
    'recent_negative', '[]'::jsonb
  );

  -- Staff-only seam: receptionist and administrator share it; anonymous
  -- callers never reach it (no anon grant) and a non-staff authenticated
  -- session gets this verdict.
  if not public.is_staff() then
    return v_denied;
  end if;

  v_from := coalesce(p_date_from, v_today - 30);
  v_to := coalesce(p_date_to, v_today);
  if v_from > v_to or v_to > v_from + 366 then
    return v_denied || jsonb_build_object('code', 'invalid_date_range');
  end if;
  if v_rating is not null and (v_rating < 1 or v_rating > 5) then
    return v_denied || jsonb_build_object('code', 'invalid_rating');
  end if;
  if v_label is not null and v_label not in ('positive', 'neutral', 'negative') then
    return v_denied || jsonb_build_object('code', 'invalid_label');
  end if;
  if char_length(coalesce(v_service, '')) > 120 or char_length(coalesce(v_doctor, '')) > 120 then
    return v_denied || jsonb_build_object('code', 'invalid_filter');
  end if;

  -- The ONE filtered row set every tab below reads. The satisfaction
  -- label filter selects analyzed rows with that label only.
  create temp table feedback_dashboard_rows on commit drop as
  select
    s.id,
    s.feedback_code,
    s.service_slug,
    s.doctor_slug,
    s.overall_rating,
    s.contact_requested,
    s.patient_name,
    s.patient_phone,
    s.created_at,
    s.visit_date,
    a.satisfaction_label,
    a.severity,
    a.issue_summary,
    a.issue_categories,
    a.analyzed_at
  from public.feedback_submissions s
  left join public.feedback_analysis a
    on a.feedback_submission_id = s.id
  where s.visit_date between v_from and v_to
    and (v_service is null or s.service_slug = v_service)
    and (v_doctor is null or s.doctor_slug = v_doctor)
    and (v_rating is null or s.overall_rating = v_rating)
    and (v_label is null or a.satisfaction_label = v_label);

  -- Overview ----------------------------------------------------------------
  select jsonb_build_object(
    'total_submissions', count(*),
    'average_rating', (select round(avg(overall_rating)::numeric, 2) from feedback_dashboard_rows),
    'analyzed', count(*) filter (where analyzed_at is not null),
    'satisfaction_rate', (
      select case when count(*) = 0 then null::numeric
                  else round(count(*) filter (where satisfaction_label = 'positive')::numeric / count(*), 4) end
      from feedback_dashboard_rows where analyzed_at is not null),
    'contact_request_rate', (
      select case when count(*) = 0 then null::numeric
                  else round(count(*) filter (where contact_requested)::numeric / count(*), 4) end
      from feedback_dashboard_rows)
  ) into v_overview from feedback_dashboard_rows;

  -- Per-doctor / per-service breakdowns -------------------------------------
  -- Top categories come from the analyzed rows' issue_categories arrays,
  -- counted over the filtered set, most-common first (ties alphabetical).
  with doctor_rows as (
    select doctor_slug,
      count(*) as submissions,
      round(avg(overall_rating)::numeric, 2) as average_rating,
      count(*) filter (where satisfaction_label = 'positive') as positive,
      count(*) filter (where satisfaction_label = 'neutral') as neutral,
      count(*) filter (where satisfaction_label = 'negative') as negative,
      (
        select coalesce(jsonb_agg(jsonb_build_object('category', category, 'count', count)
          order by count desc, category asc), '[]'::jsonb)
        from (
          select category, count(*) as count
          from (
            select unnest(issue_categories) as category
            from feedback_dashboard_rows r2
            where r2.doctor_slug = r1.doctor_slug and r2.analyzed_at is not null
          ) cats
          group by category
          order by count desc, category asc
          limit 3
        ) top
      ) as top_categories
    from feedback_dashboard_rows r1
    group by doctor_slug
    order by submissions desc, doctor_slug asc
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'doctor_slug', d.doctor_slug,
      'doctor_name_ar', doc.name_ar,
      'doctor_name_en', doc.name_en,
      'submissions', d.submissions,
      'average_rating', d.average_rating,
      'satisfaction', jsonb_build_object(
        'positive', d.positive, 'neutral', d.neutral, 'negative', d.negative),
      'top_categories', d.top_categories
    ) order by d.submissions desc, d.doctor_slug asc), '[]'::jsonb)
  into v_per_doctor
  from doctor_rows d
  left join public.doctors doc on doc.slug = d.doctor_slug;

  with service_rows as (
    select service_slug,
      count(*) as submissions,
      round(avg(overall_rating)::numeric, 2) as average_rating,
      count(*) filter (where satisfaction_label = 'positive') as positive,
      count(*) filter (where satisfaction_label = 'neutral') as neutral,
      count(*) filter (where satisfaction_label = 'negative') as negative,
      (
        select coalesce(jsonb_agg(jsonb_build_object('category', category, 'count', count)
          order by count desc, category asc), '[]'::jsonb)
        from (
          select category, count(*) as count
          from (
            select unnest(issue_categories) as category
            from feedback_dashboard_rows r2
            where r2.service_slug = r1.service_slug and r2.analyzed_at is not null
          ) cats
          group by category
          order by count desc, category asc
          limit 3
        ) top
      ) as top_categories
    from feedback_dashboard_rows r1
    group by service_slug
    order by submissions desc, service_slug asc
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'service_slug', s.service_slug,
      'service_name_ar', svc.name_ar,
      'service_name_en', svc.name_en,
      'submissions', s.submissions,
      'average_rating', s.average_rating,
      'satisfaction', jsonb_build_object(
        'positive', s.positive, 'neutral', s.neutral, 'negative', s.negative),
      'top_categories', s.top_categories
    ) order by s.submissions desc, s.service_slug asc), '[]'::jsonb)
  into v_per_service
  from service_rows s
  left join public.services svc on svc.slug = s.service_slug;

  -- Issue analytics ----------------------------------------------------------
  select jsonb_build_object(
    'category_counts', coalesce((
      select jsonb_agg(jsonb_build_object('category', category, 'count', count)
        order by count desc, category asc)
      from (
        select category, count(*) as count
        from (
          select unnest(issue_categories) as category
          from feedback_dashboard_rows
          where analyzed_at is not null
        ) cats
        group by category
      ) all_cats
    ), '[]'::jsonb),
    'severity_breakdown', jsonb_build_object(
      'none', count(*) filter (where severity = 'none'),
      'low', count(*) filter (where severity = 'low'),
      'medium', count(*) filter (where severity = 'medium'),
      'high', count(*) filter (where severity = 'high'),
      'critical', count(*) filter (where severity = 'critical')),
    'trend', coalesce((
      select jsonb_agg(jsonb_build_object(
          'day', day,
          'submissions', submissions,
          'negative', negatives
        ) order by day asc)
      from (
        select visit_date as day,
          count(*) as submissions,
          count(*) filter (
            where satisfaction_label = 'negative'
               or (satisfaction_label is null and overall_rating <= 2)
          ) as negatives
        from feedback_dashboard_rows
        group by visit_date
      ) days
    ), '[]'::jsonb)
  ) into v_issues from feedback_dashboard_rows;

  -- Recent negative feedback --------------------------------------------------
  -- Analysis label `negative`, or an unanalyzed row rated 1-2; newest
  -- submitted first, a bounded list for the follow-up queue.
  select coalesce(jsonb_agg(jsonb_build_object(
      'feedback_code', feedback_code,
      'created_at', created_at,
      'visit_date', visit_date,
      'patient_name', patient_name,
      'patient_phone', patient_phone,
      'contact_requested', contact_requested,
      'overall_rating', overall_rating,
      'severity', severity,
      'issue_summary', issue_summary
    ) order by created_at desc), '[]'::jsonb)
  into v_recent_negative
  from (
    select feedback_code, created_at, visit_date, patient_name, patient_phone,
      contact_requested, overall_rating, severity, issue_summary
    from feedback_dashboard_rows
    where satisfaction_label = 'negative'
       or (satisfaction_label is null and overall_rating <= 2)
    order by created_at desc
    limit 10
  ) recent;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'date_range', jsonb_build_object('from', v_from, 'to', v_to),
    'cairo_today', v_today,
    'filters', jsonb_build_object('service', v_service, 'doctor', v_doctor,
      'rating', v_rating, 'label', v_label),
    'overview', v_overview,
    'per_doctor', v_per_doctor,
    'per_service', v_per_service,
    'issues', v_issues,
    'recent_negative', v_recent_negative
  );
end;
$dashboard$;

revoke execute on function public.feedback_dashboard(date, date, text, text, int, text)
  from public, anon, authenticated;
grant execute on function public.feedback_dashboard(date, date, text, text, int, text)
  to authenticated;

comment on function public.feedback_dashboard(date, date, text, text, int, text) is
  'Staff-only aggregate feedback dashboard (issue #164): overview metrics, per-doctor and per-service breakdowns, issue analytics, and the recent-negative follow-up list, computed server-side over one filtered row set; the raw tables stay deny-all.';
