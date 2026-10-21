-- Public appointment intake. Submitted patient details are not publicly readable.
create table if not exists public.appointments (
  id uuid primary key default gen_random_uuid(),
  full_name text not null,
  phone text not null,
  email text,
  service text not null,
  doctor text not null,
  appointment_date date not null,
  appointment_time text not null,
  notes text,
  status text not null default 'pending'
    check (status in ('pending', 'confirmed', 'cancelled', 'completed')),
  created_at timestamptz not null default now()
);

alter table public.appointments enable row level security;
revoke all on table public.appointments from anon, authenticated;
grant insert (full_name, phone, email, service, doctor, appointment_date, appointment_time, notes)
  on table public.appointments to anon, authenticated;
drop policy if exists "Public can submit appointments" on public.appointments;
create policy "Public can submit appointments"
  on public.appointments for insert to anon, authenticated
  with check (status = 'pending');
