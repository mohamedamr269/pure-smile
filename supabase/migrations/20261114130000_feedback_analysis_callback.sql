-- Store analysis separately from patient-submitted feedback and update the
-- processing state atomically through the service-role-only callback RPC.

create table if not exists public.feedback_analysis (
  id uuid primary key default extensions.gen_random_uuid(),
  feedback_submission_id uuid not null unique
    references public.feedback_submissions(id) on delete cascade,
  feedback_code text not null unique
    references public.feedback_submissions(feedback_code) on delete cascade,
  sentiment_score numeric(6,5) not null
    check (sentiment_score between 0 and 1),
  satisfaction_label text not null
    check (satisfaction_label in ('positive', 'neutral', 'negative')),
  issue_categories text[] not null default '{}',
  issue_summary text not null default '',
  severity text not null
    check (severity in ('none', 'low', 'medium', 'high', 'critical')),
  analyzed_at timestamptz not null default now(),
  constraint feedback_analysis_summary_length
    check (char_length(issue_summary) <= 2000),
  constraint feedback_analysis_categories_count
    check (cardinality(issue_categories) <= 7)
);

alter table public.feedback_analysis enable row level security;
revoke all on table public.feedback_analysis from public, anon, authenticated;
create policy "No direct feedback_analysis access"
  on public.feedback_analysis
  for all
  using (false)
  with check (false);

create or replace function public.record_feedback_analysis(
  p_feedback_code text,
  p_sentiment_score numeric,
  p_satisfaction_label text,
  p_issue_categories text[],
  p_issue_summary text,
  p_severity text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_submission_id uuid;
  v_categories text[] := coalesce(p_issue_categories, '{}'::text[]);
  v_summary text := btrim(regexp_replace(coalesce(p_issue_summary, ''), '[[:cntrl:]]', '', 'g'));
  v_duplicate boolean;
begin
  if p_feedback_code is null or p_feedback_code !~ '^FB-[0-9]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_feedback_code');
  end if;
  if p_sentiment_score is null or p_sentiment_score < 0 or p_sentiment_score > 1 then
    return jsonb_build_object('ok', false, 'code', 'invalid_sentiment_score');
  end if;
  if p_satisfaction_label is null or p_satisfaction_label not in ('positive', 'neutral', 'negative') then
    return jsonb_build_object('ok', false, 'code', 'invalid_satisfaction_label');
  end if;
  if p_issue_categories is null or cardinality(v_categories) > 7 or exists (
    select 1 from unnest(v_categories) as categories(category)
    where category not in ('waiting_time', 'staff', 'doctor_communication', 'facilities', 'pricing', 'cleanliness', 'other')
  ) or cardinality(v_categories) <> (
    select count(distinct category) from unnest(v_categories) as categories(category)
  ) then
    return jsonb_build_object('ok', false, 'code', 'invalid_issue_categories');
  end if;
  if p_issue_summary is null or char_length(v_summary) > 2000 then
    return jsonb_build_object('ok', false, 'code', 'invalid_issue_summary');
  end if;
  if p_severity is null or p_severity not in ('none', 'low', 'medium', 'high', 'critical') then
    return jsonb_build_object('ok', false, 'code', 'invalid_severity');
  end if;

  select s.id into v_submission_id
    from public.feedback_submissions as s
    where s.feedback_code = p_feedback_code
    for update;
  if v_submission_id is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  select exists (
    select 1 from public.feedback_analysis as a
    where a.feedback_submission_id = v_submission_id
  ) into v_duplicate;

  insert into public.feedback_analysis (
    feedback_submission_id,
    feedback_code,
    sentiment_score,
    satisfaction_label,
    issue_categories,
    issue_summary,
    severity,
    analyzed_at
  ) values (
    v_submission_id,
    p_feedback_code,
    p_sentiment_score,
    p_satisfaction_label,
    v_categories,
    v_summary,
    p_severity,
    now()
  )
  on conflict (feedback_submission_id) do update set
    sentiment_score = excluded.sentiment_score,
    satisfaction_label = excluded.satisfaction_label,
    issue_categories = excluded.issue_categories,
    issue_summary = excluded.issue_summary,
    severity = excluded.severity,
    analyzed_at = excluded.analyzed_at;

  update public.feedback_submissions
    set processing_status = 'analyzed'
    where id = v_submission_id;

  return jsonb_build_object('ok', true, 'code', null, 'duplicate', v_duplicate);
end;
$function$;

revoke execute on function public.record_feedback_analysis(text, numeric, text, text[], text, text)
  from public, anon, authenticated;
grant execute on function public.record_feedback_analysis(text, numeric, text, text[], text, text)
  to service_role;

comment on table public.feedback_analysis is
  'Pipeline-generated feedback analysis (issue #163), separated from original submissions and readable only through authorized service paths.';
comment on function public.record_feedback_analysis(text, numeric, text, text[], text, text) is
  'Atomically upserts validated analysis by feedback code and transitions the source submission to analyzed; callable only by service_role.';
