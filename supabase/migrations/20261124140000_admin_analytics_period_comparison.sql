-- Compare two equivalent Cairo-calendar date ranges using the same
-- administrator-only aggregate and filter semantics as the current report.
create or replace function public.admin_analytics_period_comparison(
  p_from_date date,
  p_to_date date,
  p_previous_from_date date,
  p_previous_to_date date,
  p_doctor text default null,
  p_service text default null,
  p_status text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_current jsonb;
  v_previous jsonb;
  v_current_disrupted jsonb;
  v_previous_disrupted jsonb;
  v_statuses jsonb;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_from_date is null or p_to_date is null or p_previous_from_date is null or p_previous_to_date is null
     or p_from_date > p_to_date or p_previous_from_date > p_previous_to_date
     or (p_to_date - p_from_date) <> (p_previous_to_date - p_previous_from_date) then
    return jsonb_build_object('ok', false, 'code', 'invalid_date_range');
  end if;
  if char_length(coalesce(p_doctor, '')) > 120 or char_length(coalesce(p_service, '')) > 120
     or (p_status is not null and p_status not in ('pending', 'confirmed', 'completed', 'cancelled', 'reschedule_required')) then
    return jsonb_build_object('ok', false, 'code', 'invalid_filter');
  end if;

  v_current := public.admin_clinic_analytics(p_from_date, p_to_date, p_doctor, p_service, p_status);
  v_previous := public.admin_clinic_analytics(p_previous_from_date, p_previous_to_date, p_doctor, p_service, p_status);
  if coalesce((v_current ->> 'ok')::boolean, false) is not true then
    return jsonb_build_object('ok', false, 'code', coalesce(v_current ->> 'code', 'unavailable'));
  end if;
  if coalesce((v_previous ->> 'ok')::boolean, false) is not true then
    return jsonb_build_object('ok', false, 'code', coalesce(v_previous ->> 'code', 'unavailable'));
  end if;

  v_current_disrupted := public.admin_reschedule_required_analytics(p_from_date, p_to_date, p_doctor, p_service, p_status);
  v_previous_disrupted := public.admin_reschedule_required_analytics(p_previous_from_date, p_previous_to_date, p_doctor, p_service, p_status);
  if coalesce((v_current_disrupted ->> 'ok')::boolean, false) is not true
     or coalesce((v_previous_disrupted ->> 'ok')::boolean, false) is not true then
    return jsonb_build_object('ok', false, 'code', 'unavailable');
  end if;

  v_statuses := coalesce(v_current #> '{summary,status_breakdown}', '{}'::jsonb)
    || jsonb_build_object('reschedule_required', coalesce((v_current_disrupted ->> 'reschedule_required')::integer, 0));
  v_current := jsonb_set(v_current, '{summary,status_breakdown}', v_statuses, true);
  v_statuses := coalesce(v_previous #> '{summary,status_breakdown}', '{}'::jsonb)
    || jsonb_build_object('reschedule_required', coalesce((v_previous_disrupted ->> 'reschedule_required')::integer, 0));
  v_previous := jsonb_set(v_previous, '{summary,status_breakdown}', v_statuses, true);

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'current_range', jsonb_build_object('from', p_from_date, 'to', p_to_date),
    'previous_range', jsonb_build_object('from', p_previous_from_date, 'to', p_previous_to_date),
    'filters', jsonb_build_object('doctor', p_doctor, 'service', p_service, 'status', p_status),
    'current', jsonb_build_object(
      'appointments', (v_current #>> '{summary,total_appointments}')::integer,
      'unique_patients', (v_current #>> '{summary,unique_patients}')::integer,
      'status_breakdown', v_current #> '{summary,status_breakdown}',
      'booked_value', (v_current #>> '{booked_value,total_booked}')::numeric,
      'unpriced_appointments', (v_current #>> '{booked_value,unpriced_appointments}')::integer,
      'recorded_revenue', (v_current #>> '{finance,total_revenue}')::numeric,
      'recorded_expenses', (v_current #>> '{finance,total_expenses}')::numeric,
      'recorded_net', (v_current #>> '{finance,net_income}')::numeric
    ),
    'previous', jsonb_build_object(
      'appointments', (v_previous #>> '{summary,total_appointments}')::integer,
      'unique_patients', (v_previous #>> '{summary,unique_patients}')::integer,
      'status_breakdown', v_previous #> '{summary,status_breakdown}',
      'booked_value', (v_previous #>> '{booked_value,total_booked}')::numeric,
      'unpriced_appointments', (v_previous #>> '{booked_value,unpriced_appointments}')::integer,
      'recorded_revenue', (v_previous #>> '{finance,total_revenue}')::numeric,
      'recorded_expenses', (v_previous #>> '{finance,total_expenses}')::numeric,
      'recorded_net', (v_previous #>> '{finance,net_income}')::numeric
    )
  );
end;
$function$;

revoke execute on function public.admin_analytics_period_comparison(date, date, date, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.admin_analytics_period_comparison(date, date, date, date, text, text, text)
  to authenticated;
comment on function public.admin_analytics_period_comparison(date, date, date, date, text, text, text) is
  'Administrator-only comparison of equal-length periods. Uses the same server analytics and role checks, including recorded ledger totals and saved booking-time value; returns aggregates only.';
