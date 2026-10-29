-- Readable staff-facing Patient IDs (issue #25).
--
--   * `patient_code` — a short, stable, human-readable Patient ID on every
--     patient record: prefix "P" plus six characters from an alphabet without
--     visually ambiguous characters (no O/0, I/1/L). Example: P7KQ2X.
--   * Server-authoritative allocation: every INSERT path (booking RPCs, the
--     staff panel's direct inserts, operator SQL) receives a code through a
--     BEFORE INSERT trigger; the RPC paths additionally retry on the
--     astronomically rare concurrent collision.
--   * Uniqueness is enforced at the DB boundary with a unique index and a
--     format CHECK constraint. Existing rows are backfilled once here without
--     touching UUID primary keys or appointment links.
--   * Staff-facing only: patient_records rows are readable by staff RLS
--     exclusively and no anonymous RPC ever returns the code. A Patient ID is
--     a poster the receptionist can read out/later search — it grants no
--     public access and reveals nothing anonymous.

create or replace function public.generate_patient_code(p_attempts integer default 25)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- Read-aloud alphabet: digits 2-9 and letters minus I, L, O, 0, 1.
  v_alphabet text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_code text;
  v_bytes bytea;
  v_i int;
  v_j int;
  v_attempt int := 0;
begin
  loop
    v_attempt := v_attempt + 1;
    if v_attempt > greatest(coalesce(p_attempts, 25), 1) then
      raise exception 'unable to allocate a unique patient code after % attempts', v_attempt - 1;
    end if;
    v_bytes := extensions.gen_random_bytes(6);
    v_code := 'P';
    for v_i in 1..6 loop
      v_j := (get_byte(v_bytes, v_i - 1) % length(v_alphabet)) + 1;
      v_code := v_code || substr(v_alphabet, v_j, 1);
    end loop;
    -- Serialize a same-code collision so the second generator observes the
    -- committed code and retries before the unique index is checked.
    perform pg_advisory_xact_lock(pg_catalog.hashtext(v_code)::bigint);
    exit when not exists (
      select 1 from public.patient_records where patient_code = v_code
    );
  end loop;
  return v_code;
end;
$$;
revoke execute on function public.generate_patient_code(integer) from public, anon, authenticated;
grant execute on function public.generate_patient_code(integer) to service_role;

alter table public.patient_records add column if not exists patient_code text;

-- Backfill once: every existing (and new) patient record carries a short,
-- stable Patient ID. Existing rows are updated in place; UUID primary keys,
-- appointment links, and contact details are never touched.
do $$
declare
  r record;
begin
  for r in select id from public.patient_records where patient_code is null order by id
  loop
    update public.patient_records
       set patient_code = public.generate_patient_code()
     where id = r.id;
  end loop;
end;
$$;

-- Format integrity at the boundary regardless of who writes the column.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.patient_records'::regclass
      and conname = 'patient_records_patient_code_format'
  ) then
    alter table public.patient_records
      add constraint patient_records_patient_code_format
      check (patient_code ~ '^P[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{6}$');
  end if;
end;
$$;

create unique index if not exists patient_records_patient_code_key
  on public.patient_records (patient_code);

alter table public.patient_records alter column patient_code set not null;

-- Server-side allocation for every insert path, including direct staff
-- table access. Client-supplied values are ignored so the database is the
-- only allocator.
create or replace function public.ensure_patient_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.patient_code := public.generate_patient_code();
  return new;
end;
$$;
revoke execute on function public.ensure_patient_code() from public, anon, authenticated;
drop trigger if exists patient_records_ensure_code on public.patient_records;
create trigger patient_records_ensure_code
  before insert on public.patient_records
  for each row
  execute function public.ensure_patient_code();

create or replace function public.prevent_patient_code_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.patient_code is distinct from old.patient_code then
    raise exception using errcode = 'check_violation', message = 'Patient IDs cannot be changed';
  end if;
  return new;
end;
$$;
revoke execute on function public.prevent_patient_code_change() from public, anon, authenticated;
drop trigger if exists patient_records_patient_code_immutable on public.patient_records;
create trigger patient_records_patient_code_immutable
  before update of patient_code on public.patient_records
  for each row
  execute function public.prevent_patient_code_change();

-- Staff search gains live partial Patient ID lookup alongside phone, name,
-- and e-mail. IDs match either by prefix (including a typed P) or by an
-- internal fragment of at least three alphanumeric characters; that supports
-- fragments containing only letters or digits while keeping one-character
-- searches from flooding the staff results. Phone searches match normalized
-- digit fragments anywhere in the number. Ambiguous records remain explicit;
-- never auto-merging anything remains the rule (issue #15).
create or replace function public.search_patient_records(p_query text)
returns setof public.patient_records
language sql
stable
security definer
set search_path = ''
as $$
  with query as (
    select
      public.normalize_phone(p_query) as normalized_phone,
      regexp_replace(btrim(coalesce(p_query, '')), '[%_]', ' ', 'g') as text_query,
      upper(regexp_replace(btrim(coalesce(p_query, '')), '[^A-Za-z0-9]', '', 'g')) as id_query
  )
  select patient.*
    from public.patient_records as patient
    cross join query
   where public.is_staff()
     and (
       (query.normalized_phone <> '' and public.normalize_phone(patient.phone) like '%' || query.normalized_phone || '%')
       or (query.text_query <> '' and patient.full_name ilike '%' || query.text_query || '%')
       or (query.text_query <> '' and coalesce(patient.email, '') ilike '%' || query.text_query || '%')
       or (query.id_query like 'P%'
           and length(query.id_query) between 2 and 7
           and patient.patient_code like query.id_query || '%')
       or (query.id_query ~ '[0-9]'
           and query.id_query ~ '[A-Z]'
           and not (query.id_query like 'P%')
           and length(query.id_query) between 3 and 7
           and patient.patient_code like 'P' || query.id_query || '%')
       or (length(query.id_query) between 3 and 7
           and patient.patient_code like '%' || query.id_query || '%')
     )
   order by
     case
       when query.id_query = patient.patient_code then 0
       when query.id_query like 'P%' and length(query.id_query) between 2 and 7
            and patient.patient_code like query.id_query || '%' then 1
       when query.id_query ~ '[0-9]' and query.id_query ~ '[A-Z]'
            and length(query.id_query) between 3 and 7
            and patient.patient_code like 'P' || query.id_query || '%' then 2
       when length(query.id_query) between 3 and 7
            and patient.patient_code like '%' || query.id_query || '%' then 3
       when query.normalized_phone <> '' and public.normalize_phone(patient.phone) = query.normalized_phone then 4
       when query.normalized_phone <> '' and public.normalize_phone(patient.phone) like query.normalized_phone || '%' then 5
       when query.normalized_phone <> '' and public.normalize_phone(patient.phone) like '%' || query.normalized_phone || '%' then 6
       when coalesce(patient.email, '') ilike query.text_query then 7
       else 8
     end,
     lower(patient.full_name)
   limit 50;
$$;
revoke execute on function public.search_patient_records(text) from public, anon;
grant execute on function public.search_patient_records(text) to authenticated;
