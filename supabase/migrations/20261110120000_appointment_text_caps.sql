-- Issue #114 (spec #96, from confirmed lead #101): cap the anonymous
-- booking free-text columns to mirror the sibling anonymous path
-- (`contact_messages`: full_name 2–160, message ≤ 5000) and the client
-- `maxLength` values added to the booking form in the same change.
--
-- `book_appointment` enforces only minimums (name ≥ 2, phone ≥ 6) and
-- stores `btrim(p_notes)` verbatim; without these CHECKs a single
-- anonymous call persisted multi-megabyte patient text (#101 Stage 1
-- proved 10 MB accepted). Forward-only: adds two constraints; existing
-- rows are validated in place by `add constraint`.

alter table public.appointments
  add constraint appointments_full_name_length
  check (length(btrim(full_name)) between 2 and 160);

alter table public.appointments
  add constraint appointments_notes_length
  check (notes is null or length(btrim(notes)) <= 5000);
