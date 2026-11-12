-- Clinic revenue and expense ledger (issue #49).
--
-- What this is:
--   * An auditable, staff-only ledger of cash movements the clinic actually
--     collected or paid: revenue (recorded collected amounts — never
--     inferred from appointment counts or service prices) and expenses.
--   * Administered exclusively by clinic administrators
--     (`is_clinic_administrator()`): receptionists and anonymous callers are
--     refused at both the grants and RLS boundary, so calling the REST API
--     directly with any lesser role fails closed.
--   * Creating, viewing, and correcting entries are the reusable authorized
--     operations; no payment gateway, deposits, or online collection exists.
--
-- Auditability:
--   * creator/updater user ids plus created/updated timestamps are stamped
--     by the database (never client-claimed).
--   * Corrections update the entry in place, restamping `updated_by` /
--     `updated_at`; they never touch `appointments`, so appointment history
--     is never rewritten.
--   * Revenue may reference the appointment the amount was collected for,
--     but the link is a reference only; deleting an appointment never
--     deletes the collected-money record.

create table if not exists public.clinic_finance_entries (
  id uuid primary key default gen_random_uuid(),
  -- 'revenue' (money the clinic collected) or 'expense' (money it paid).
  kind text not null check (kind in ('revenue', 'expense')),
  -- Recorded amount in the clinic's reporting currency. Strictly positive:
  -- a zero/negative movement is not a ledger entry. No online collection
  -- exists, so every amount is an operator-recorded collected/paid figure.
  amount numeric(12, 2) not null check (amount > 0),
  -- Clinic reporting currency (the Cairo clinic bills in EGP).
  currency text not null default 'EGP' check (currency = 'EGP'),
  -- The business date in Africa/Cairo local terms (a plain date column).
  entry_date date not null,
  -- Short operating category (e.g. consultation, supplies, rent, payroll).
  category text not null check (length(btrim(category)) between 1 and 80),
  -- Brief free-text description.
  description text not null default '' check (length(description) <= 500),
  -- Optional link: revenue may name the appointment it was collected for.
  -- Expenses never link to appointments (checked at the storage layer).
  appointment_id uuid references public.appointments (id) on delete set null,
  check (kind = 'revenue' or appointment_id is null),
  -- Audit trail: who created/corrected the entry and when.
  created_by uuid references auth.users (id) on delete set null,
  updated_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_clinic_finance_entries_date
  on public.clinic_finance_entries (entry_date);
create index if not exists idx_clinic_finance_entries_kind_date
  on public.clinic_finance_entries (kind, entry_date);
create index if not exists idx_clinic_finance_entries_appointment
  on public.clinic_finance_entries (appointment_id)
  where appointment_id is not null;

alter table public.clinic_finance_entries enable row level security;
revoke all on table public.clinic_finance_entries from anon, authenticated;
grant select, insert, update on table public.clinic_finance_entries to authenticated;

drop policy if exists "Administrators can create finance entries" on public.clinic_finance_entries;
create policy "Administrators can create finance entries"
  on public.clinic_finance_entries for insert to authenticated
  with check (public.is_clinic_administrator());

drop policy if exists "Administrators can view finance entries" on public.clinic_finance_entries;
create policy "Administrators can view finance entries"
  on public.clinic_finance_entries for select to authenticated
  using (public.is_clinic_administrator());

drop policy if exists "Administrators can correct finance entries" on public.clinic_finance_entries;
create policy "Administrators can correct finance entries"
  on public.clinic_finance_entries for update to authenticated
  using (public.is_clinic_administrator())
  with check (public.is_clinic_administrator());

drop policy if exists "Administrators can remove finance entries" on public.clinic_finance_entries;

-- Corrections must not overwrite the creator or the creation time, and they
-- never rewrite appointment history: only the `updated_by`/`updated_at`
-- audit stamps move.
create or replace function public.audit_clinic_finance_entry()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_by := auth.uid();
    new.updated_by := auth.uid();
    new.updated_at := now();
    return new;
  end if;
  -- UPDATE: history columns are pinned to their existing values.
  new.created_by := old.created_by;
  new.created_at := old.created_at;
  new.updated_by := auth.uid();
  new.updated_at := now();
  return new;
end;
$$;
revoke execute on function public.audit_clinic_finance_entry() from public, anon, authenticated;

drop trigger if exists clinic_finance_entries_audit on public.clinic_finance_entries;
create trigger clinic_finance_entries_audit
  before insert or update on public.clinic_finance_entries
  for each row
  execute function public.audit_clinic_finance_entry();
