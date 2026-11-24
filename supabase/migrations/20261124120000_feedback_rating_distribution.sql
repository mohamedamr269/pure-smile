-- Add a complete one-through-five rating distribution to the staff feedback dashboard.
-- This is a separate aggregate-only RPC to keep the already-shipped dashboard
-- contract backward compatible while the UI rolls out the rating chart.
create or replace function public.feedback_rating_distribution(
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
as $function$
declare
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_from date := coalesce(p_date_from, (now() at time zone 'Africa/Cairo')::date - 30);
  v_to date := coalesce(p_date_to, (now() at time zone 'Africa/Cairo')::date);
  v_service text := nullif(btrim(coalesce(p_service, '')), '');
  v_doctor text := nullif(btrim(coalesce(p_doctor, '')), '');
  v_label text := nullif(btrim(coalesce(p_label, '')), '');
  v_distribution jsonb;
  v_code text := null;
begin
  if not public.is_staff() then
    return jsonb_build_object('ok', false, 'code', 'forbidden', 'rating_distribution', '[]'::jsonb);
  end if;

  if v_from > v_to or v_to > v_from + 366 then
    v_code := 'invalid_date_range';
  elsif p_rating is not null and (p_rating < 1 or p_rating > 5) then
    v_code := 'invalid_rating';
  elsif v_label is not null and v_label not in ('positive', 'neutral', 'negative') then
    v_code := 'invalid_label';
  elsif char_length(coalesce(v_service, '')) > 120 or char_length(coalesce(v_doctor, '')) > 120 then
    v_code := 'invalid_filter';
  end if;
  if v_code is not null then
    return jsonb_build_object('ok', false, 'code', v_code, 'rating_distribution', '[]'::jsonb);
  end if;

  select coalesce(
    jsonb_agg(jsonb_build_object('rating', rating, 'count', submissions) order by rating),
    '[]'::jsonb
  ) into v_distribution
  from (
    select rating_points.rating, count(s.id)::int as submissions
    from generate_series(1, 5) as rating_points(rating)
    left join public.feedback_submissions s
      on s.overall_rating = rating_points.rating
      and s.visit_date between v_from and v_to
      and (v_service is null or s.service_slug = v_service)
      and (v_doctor is null or s.doctor_slug = v_doctor)
      and (p_rating is null or s.overall_rating = p_rating)
      and (v_label is null or exists (
        select 1
        from public.feedback_analysis a
        where a.feedback_submission_id = s.id
          and a.satisfaction_label = v_label
      ))
    group by rating_points.rating
  ) distribution;

  return jsonb_build_object(
    'ok', true,
    'code', null,
    'date_range', jsonb_build_object('from', v_from, 'to', v_to),
    'rating_distribution', v_distribution
  );
end;
$function$;

revoke execute on function public.feedback_rating_distribution(date, date, text, text, int, text)
  from public, anon, authenticated;
grant execute on function public.feedback_rating_distribution(date, date, text, text, int, text)
  to authenticated;

comment on function public.feedback_rating_distribution(date, date, text, text, int, text) is
  'Staff-only aggregate count by each rating from 1 to 5, scoped to the same Cairo visit-date and feedback filters; no raw patient fields are returned.';

