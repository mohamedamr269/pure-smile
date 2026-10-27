-- One live self-service credential per appointment.
--
-- appointment_access_tokens previously allowed many rows for the same
-- appointment_id, so two confirmation requests could each store a usable
-- token. This constraint makes the losing insert fail instead.
--
-- If duplicate appointment_id rows already exist, this migration fails and
-- leaves them in place. It does not delete or merge token rows.

alter table public.appointment_access_tokens
  add constraint appointment_access_tokens_appointment_id_key unique (appointment_id);
