-- Two showcase staff roles (issue #11): receptionist and administrator.
--
-- Behavior contract:
--   * `staff_members` gains a server-authoritative `role` column
--     ('receptionist' | 'administrator'). There is no INSERT/UPDATE/DELETE
--     grant or policy for anon, authenticated on this table — only an
--     operator carrying the service role can provision a staff account or
--     change its role, so nobody can register staff or self-assign a role.
--   * `is_staff()` keeps meaning "any active staff member" and remains the
--     gate for the SHARED appointment workflow (both roles manage
--     appointments, including the staff_reschedule RPC).
--   * NEW `is_clinic_administrator()` means "active staff whose
--     role = 'administrator'" and becomes the gate for clinic
--     administration: services, service eligibility, weekly hours, and
--     schedule exceptions. Hiding controls in the staff panel is not the
--     boundary — these RLS policies are; a receptionist calling the API
--     directly cannot administer them.
--
-- Existing staff rows (e.g. the pre-#11 demo account and real employees in
-- SETUP.md deployments) keep every power they had before this migration via
-- the 'administrator' default, so an upgrade never silently demotes anyone;
-- provisioning helpers (demo setup, operator SQL) set the role explicitly.

alter table public.staff_members
  add column if not exists role text;

-- Backfill only rows that existed before this migration. Do not leave a
-- default behind: every future operator-created staff row must name its role.
update public.staff_members
   set role = 'administrator'
 where role is null;

alter table public.staff_members
  alter column role set not null,
  alter column role drop default;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.staff_members'::regclass
      and conname = 'staff_members_role_check'
  ) then
    alter table public.staff_members
      add constraint staff_members_role_check
      check (role in ('receptionist', 'administrator'));
  end if;
end;
$$;

-- Defense in depth for role self-assignment: re-assert that authenticated
-- users hold no write privilege on the roster (the SELECT grant is the only
-- one; the read-your-own-row policy below stays non-recursive).
revoke insert, update, delete on table public.staff_members from anon, authenticated;

create or replace function public.is_clinic_administrator()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.staff_members
    where user_id = auth.uid()
      and is_active
      and role = 'administrator'
  );
$$;

revoke execute on function public.is_clinic_administrator() from public;
grant execute on function public.is_clinic_administrator() to anon, authenticated;

-- Administration switches from any-staff (is_staff) to admin-only. The
-- appointments policy is deliberately NOT switched: both showcase roles
-- manage the shared appointment workflow (issue #11).
drop policy if exists "Staff manage weekly hours" on public.doctor_weekly_hours;
create policy "Staff manage weekly hours"
  on public.doctor_weekly_hours for all to authenticated
  using (public.is_clinic_administrator())
  with check (public.is_clinic_administrator());

drop policy if exists "Staff manage schedule exceptions" on public.schedule_exceptions;
create policy "Staff manage schedule exceptions"
  on public.schedule_exceptions for all to authenticated
  using (public.is_clinic_administrator())
  with check (public.is_clinic_administrator());

drop policy if exists "Staff manage services" on public.services;
create policy "Staff manage services"
  on public.services for all to authenticated
  using (public.is_clinic_administrator())
  with check (public.is_clinic_administrator());

drop policy if exists "Staff manage doctor services" on public.doctor_services;
create policy "Staff manage doctor services"
  on public.doctor_services for all to authenticated
  using (public.is_clinic_administrator())
  with check (public.is_clinic_administrator());

-- Doctor profile writes are also administrator-only. Keep the existing
-- public read policy for active profiles; the staff panel editor is delivered
-- separately, but direct API writes are authorized here now.
grant insert, update, delete on table public.doctors to authenticated;
drop policy if exists "Administrators manage doctors" on public.doctors;
create policy "Administrators manage doctors"
  on public.doctors for all to authenticated
  using (public.is_clinic_administrator())
  with check (public.is_clinic_administrator());
