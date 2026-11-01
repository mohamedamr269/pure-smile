-- Provider message id for appointment notifications (issue #35).
--
-- The delivery worker (n8n) reports each attempt's outcome through the
-- atomic claim/report seam of issue #34. When the WhatsApp provider accepts
-- a send it returns a provider message id; that identifier is the
-- worker-side delivery evidence and this migration gives it a safe home on
-- the tracking row itself.
--
-- Strictly additive:
--   * a nullable `provider_message_id` column — stamped ONLY once a row is
--     `sent`, only with a bounded, provider-shaped identifier (no raw
--     provider errors, no patient data, no free-form text). `sent_at` stays
--     the authoritative delivery evidence; this column is supplementary.
--   * `record_appointment_notification_provider_id` — a new, narrowly
--     scoped service-role RPC the delivery boundary calls right AFTER a
--     successful report. The existing issue #34 claim/report RPC signatures
--     and semantics are untouched.
--
-- Non-atomic by design: a crash after a successful report but before this
-- stamp leaves the row `sent` with the sent time intact and simply no
-- provider id — the delivery itself is never owed or repeated because of a
-- missing supplementary identifier.

alter table public.appointment_notifications
  add column if not exists provider_message_id text;

-- Bounded identifier: short and provider-shaped. The delivery boundary
-- validates the same shape before forwarding; this check is defense in
-- depth so no writer can persist a raw provider error text here.
alter table public.appointment_notifications
  add constraint appointment_notifications_provider_message_id_shape
  check (provider_message_id is null or char_length(provider_message_id) <= 128);

create or replace function public.record_appointment_notification_provider_id(
  p_notification_id uuid,
  p_provider_message_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id text;
begin
  -- Only a bounded, provider-shaped identifier is ever stored.
  if p_provider_message_id is null
     or btrim(p_provider_message_id) = ''
     or char_length(p_provider_message_id) > 128
     or p_provider_message_id !~ '^[A-Za-z0-9+/=._:-]+$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_message_id');
  end if;

  v_id := btrim(p_provider_message_id);

  -- Stamping is delivery evidence bookkeeping: it applies only to a row the
  -- worker already reported as successfully sent. A cancelled, pending,
  -- sending, or failed row never gains a provider id.
  update public.appointment_notifications
     set provider_message_id = v_id,
         updated_at = now()
   where id = p_notification_id
     and status = 'sent';

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_sent');
  end if;

  return jsonb_build_object('ok', true, 'code', null, 'provider_message_id', v_id);
end;
$$;

-- The stamp is part of the worker seam: anon and direct panel identities
-- never record provider identifiers.
revoke execute on function public.record_appointment_notification_provider_id(uuid, text)
  from public, anon, authenticated;
grant execute on function public.record_appointment_notification_provider_id(uuid, text)
  to service_role;
