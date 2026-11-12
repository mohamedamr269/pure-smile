-- Validate patient contact fields at the database boundary as well as the
-- website and Edge Function boundaries. Existing legacy rows are not scanned
-- or rewritten; unchanged legacy contact values remain editable elsewhere.

create or replace function public.is_plausible_contact_phone(p_phone text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p_phone is not null
    and btrim(p_phone) ~ '^\+?[0-9][0-9[:space:]().-]*$'
    and length(regexp_replace(p_phone, '[^0-9]', '', 'g')) between 10 and 15
    and regexp_replace(p_phone, '[^0-9]', '', 'g') !~ '^([0-9])\1+$';
$$;

create or replace function public.validate_patient_contact_fields()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if tg_op = 'INSERT' then
    if not public.is_plausible_contact_phone(new.phone) then
      raise check_violation using message = 'invalid_phone';
    end if;
    if new.email is not null and btrim(new.email) <> ''
       and new.email !~* $email$^([A-Z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@[A-Z0-9]([A-Z0-9-]{0,61}[A-Z0-9])?(\.[A-Z0-9]([A-Z0-9-]{0,61}[A-Z0-9])?)+$$email$ then
      raise check_violation using message = 'invalid_email';
    end if;
    return new;
  end if;

  if old.phone is distinct from new.phone
     and not public.is_plausible_contact_phone(new.phone) then
    raise check_violation using message = 'invalid_phone';
  end if;

  if old.email is distinct from new.email
     and new.email is not null and btrim(new.email) <> ''
     and new.email !~* $email$^([A-Z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@[A-Z0-9]([A-Z0-9-]{0,61}[A-Z0-9])?(\.[A-Z0-9]([A-Z0-9-]{0,61}[A-Z0-9])?)+$$email$ then
    raise check_violation using message = 'invalid_email';
  end if;

  return new;
end;
$function$;

drop trigger if exists validate_appointment_contact_fields on public.appointments;
create trigger validate_appointment_contact_fields
  before insert or update of phone, email on public.appointments
  for each row execute function public.validate_patient_contact_fields();

drop trigger if exists validate_patient_record_contact_fields on public.patient_records;
create trigger validate_patient_record_contact_fields
  before insert or update of phone, email on public.patient_records
  for each row execute function public.validate_patient_contact_fields();

revoke execute on function public.is_plausible_contact_phone(text) from public;
revoke execute on function public.validate_patient_contact_fields() from public, anon, authenticated;
