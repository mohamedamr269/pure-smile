-- Add a new secure self-service link to every delivered reschedule event.
-- Raw link material is kept encrypted in the outbox until delivery completes;
-- only the token hash is stored in appointment_access_tokens.

alter table public.appointment_access_tokens
  add column if not exists is_primary boolean not null default true;

alter table public.appointment_access_tokens
  drop constraint if exists appointment_access_tokens_appointment_id_key;

create unique index if not exists appointment_access_tokens_one_primary_per_appointment_idx
  on public.appointment_access_tokens (appointment_id)
  where is_primary;

create index if not exists appointment_access_tokens_appointment_created_idx
  on public.appointment_access_tokens (appointment_id, created_at desc);

comment on column public.appointment_access_tokens.is_primary is
  'True for the initial booking-confirmation link. Reschedule notifications add additional secure hashes without invalidating earlier patient links.';

alter table public.appointment_webhook_events
  add column if not exists self_service_token_envelope text;

comment on column public.appointment_webhook_events.self_service_token_envelope is
  'AES-GCM encrypted reschedule link token for stable delivery retries; never plaintext and never included in webhook payloads.';

-- Preserve the previous rules/cutoffs while adding exact credential attribution
-- for link-token changes. With multiple valid links, selecting the newest token
-- would otherwise miss a pending event created by an older still-valid link.
alter function public.self_service_cancel(text, text)
  rename to self_service_cancel_before_reschedule_link;

revoke execute on function public.self_service_cancel_before_reschedule_link(text, text)
  from public, anon, authenticated, service_role;

create function public.self_service_cancel(
  p_token text,
  p_session_token text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
begin
  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');
  perform set_config('app.change_authorization_hash', v_hash, true);
  return public.self_service_cancel_before_reschedule_link(p_token, p_session_token);
end;
$$;

revoke execute on function public.self_service_cancel(text, text) from public;
grant execute on function public.self_service_cancel(text, text) to anon, authenticated;

alter function public.self_service_reschedule(text, timestamptz, text)
  rename to self_service_reschedule_before_reschedule_link;

revoke execute on function public.self_service_reschedule_before_reschedule_link(text, timestamptz, text)
  from public, anon, authenticated, service_role;

create function public.self_service_reschedule(
  p_token text,
  p_start timestamptz,
  p_session_token text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
begin
  v_hash := encode(extensions.digest(btrim(coalesce(p_session_token, p_token, '')), 'sha256'), 'hex');
  perform set_config('app.change_authorization_hash', v_hash, true);
  return public.self_service_reschedule_before_reschedule_link(p_token, p_start, p_session_token);
end;
$$;

revoke execute on function public.self_service_reschedule(text, timestamptz, text) from public;
grant execute on function public.self_service_reschedule(text, timestamptz, text) to anon, authenticated;
