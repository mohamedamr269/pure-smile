-- Add the schedule-disruption status to administrator chart aggregates.
-- This additive, aggregate-only RPC keeps the existing analytics contract
-- and role gate intact while ensuring status proportions include all visits.
create or replace function public.admin_reschedule_required_analytics(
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
as $function$
declare
  v_count int := 0;
  v_daily jsonb := '[]'::jsonb;
  v_code text := null;
begin
  if not public.is_clinic_administrator() then
    return jsonb_build_object('ok', false, 'code', 'forbidden');
  end if;

  if p_from_date is null or p_to_date is null or p_from_date > p_to_date then
    v_code := 'invalid_date_range';
  elsif p_status is not null and p_status not in ('pending', 'confirmed', 'completed', 'cancelled', 'reschedule_required') then
    v_code := 'invalid_status';
  elsif char_length(coalesce(p_doctor, '')) > 120 or char_length(coalesce(p_service, '')) > 120 then
    v_code := 'invalid_filter';
  end if;

  if v_code is not null then
    return jsonb_build_object('ok', false, 'code', v_code);
  end if;

  if p_status is null or p_status = 'reschedule_required' then
    select count(*)::int
      into v_count
      from public.appointments a
     where a.appointment_date between p_from_date and p_to_date
       and a.status = 'reschedule_required'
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
       );

    select coalesce(jsonb_agg(jsonb_build_object('date', daily.date, 'count', daily.count) order by daily.date), '[]'::jsonb)
      into v_daily
      from (
        select a.appointment_date as date, count(*)::int as count
          from public.appointments a
         where a.appointment_date between p_from_date and p_to_date
           and a.status = 'reschedule_required'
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
         group by a.appointment_date
      ) daily;
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'date_range', jsonb_build_object('from', p_from_date, 'to', p_to_date),
    'filters', jsonb_build_object('doctor', p_doctor, 'service', p_service, 'status', p_status),
    'reschedule_required', v_count,
    'daily', v_daily
  );
end;
$function$;

revoke execute on function public.admin_reschedule_required_analytics(date, date, text, text, text)
  from public, anon, authenticated;
grant execute on function public.admin_reschedule_required_analytics(date, date, text, text, text)
  to authenticated;

comment on function public.admin_reschedule_required_analytics(date, date, text, text, text) is
  'Administrator-only aggregate counts for reschedule_required appointments, scoped like admin_clinic_analytics; returns no patient identifiers.';
