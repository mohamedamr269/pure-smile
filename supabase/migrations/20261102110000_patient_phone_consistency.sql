-- Patient-record identity consistency for duplicates and safe reuse
-- (issue #48).
--
--   * One canonical phone normalization (`normalize_phone`, the Egyptian
--     +20xx <-> 0xx aware cleaner introduced with issue #15) now applies at
--     the storage boundary of `patient_records` itself: both booking paths —
--     online booking and staff-led creation — funnel through these same
--     rows, so a receptionist typing "+20 100 123 4567" and a patient typing
--     "201001234567" land on the same canonical contact identity. Matching,
--     searches, roster lookups, and the booking RPCs already normalize the
--     same way, so every identity comparison below now runs on normalized
--     data by construction.
--   * Identity recheck for repeated/concurrent booking already lives inside
--     the transactional booking RPCs (phone-keyed advisory lock + recheck
--     within the lock for online; explicit selection or the same
--     same-person/ambiguous resolution for staff) and is pinned by the
--     integration tests; no per-person auto-merge exists anywhere.
--   * Nothing retro-rewrites history beyond the row's own stored phone: the
--     trigger normalizes the row's contact detail on its own write.

-- Keep the display form tight and the matching form canonical: strip
-- non-digits and canonicalize the Egyptian country prefix.
create or replace function public.normalize_patient_record_phone()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.phone := btrim(new.phone);
  if new.phone is not null and new.phone <> '' then
    new.phone := public.normalize_phone(new.phone);
  end if;
  return new;
end;
$$;
revoke execute on function public.normalize_patient_record_phone() from public, anon, authenticated;

drop trigger if exists patient_records_normalize_phone on public.patient_records;
create trigger patient_records_normalize_phone
  before insert or update of phone on public.patient_records
  for each row
  execute function public.normalize_patient_record_phone();

-- The normalized-phone index made matching exact (issue #15). Rebuild the
-- function below is unnecessary — normalize_phone is immutable and the
-- trigger is transparent to it.
