-- Public catalogs are read-only. Public booking/contact forms may insert
-- records, but anonymous visitors cannot read patient data or manage records.

create table if not exists public.services (
  slug text primary key,
  name_ar text not null,
  name_en text not null,
  description_ar text not null default '',
  description_en text not null default '',
  duration_minutes integer check (duration_minutes is null or duration_minutes > 0),
  pain_level text check (pain_level is null or pain_level in ('painless', 'mild', 'moderate')),
  icon text,
  image_url text,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.doctors (
  slug text primary key,
  name_ar text not null,
  name_en text not null,
  specialty_ar text not null,
  specialty_en text not null,
  bio_ar text not null default '',
  bio_en text not null default '',
  years_experience smallint check (years_experience is null or years_experience >= 0),
  image_url text,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.contact_messages (
  id uuid primary key default gen_random_uuid(),
  full_name text not null check (length(btrim(full_name)) between 2 and 160),
  email text not null,
  message text not null check (length(btrim(message)) between 1 and 5000),
  status text not null default 'new' check (status in ('new', 'read', 'replied', 'archived')),
  created_at timestamptz not null default now()
);

-- Tighten the original demo policies if that migration was already deployed.
drop policy if exists "anon_select_appointments" on public.appointments;
drop policy if exists "anon_insert_appointments" on public.appointments;
drop policy if exists "anon_update_appointments" on public.appointments;
drop policy if exists "anon_delete_appointments" on public.appointments;
drop policy if exists "Public can submit appointments" on public.appointments;
drop policy if exists "Public can submit contact messages" on public.contact_messages;
drop policy if exists "Public can read active services" on public.services;
drop policy if exists "Public can read active doctors" on public.doctors;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.appointments'::regclass
      and conname = 'appointments_status_check'
  ) then
    alter table public.appointments
      add constraint appointments_status_check
      check (status in ('pending', 'confirmed', 'cancelled', 'completed'));
  end if;
end;
$$;

alter table public.appointments enable row level security;
alter table public.services enable row level security;
alter table public.doctors enable row level security;
alter table public.contact_messages enable row level security;

revoke all on table public.appointments, public.contact_messages from anon, authenticated;
revoke all on table public.services, public.doctors from anon, authenticated;
grant insert (full_name, phone, email, service, doctor, appointment_date, appointment_time, notes)
  on table public.appointments to anon, authenticated;
grant insert (full_name, email, message)
  on table public.contact_messages to anon, authenticated;
grant select on table public.services, public.doctors to anon, authenticated;

create policy "Public can submit appointments"
  on public.appointments for insert to anon, authenticated
  with check (status = 'pending');
create policy "Public can submit contact messages"
  on public.contact_messages for insert to anon, authenticated
  with check (status = 'new');
create policy "Public can read active services"
  on public.services for select to anon, authenticated using (is_active);
create policy "Public can read active doctors"
  on public.doctors for select to anon, authenticated using (is_active);

insert into public.services (slug, name_ar, name_en, description_ar, description_en, duration_minutes, pain_level, icon, image_url) values
  ('teeth-cleaning', 'تنظيف الأسنان', 'Teeth Cleaning', 'تنظيف لطيف لإزالة الجير والبلاك والحفاظ على صحة اللثة.', 'A gentle cleaning to remove plaque and tartar and support healthy gums.', 45, 'painless', 'Sparkles', 'https://images.pexels.com/photos/6502543/pexels-photo-6502543.jpeg?auto=compress&cs=tinysrgb&h=650&w=940'),
  ('teeth-whitening', 'تبييض الأسنان', 'Teeth Whitening', 'تفتيح لون الأسنان بإشراف طبي.', 'Professional whitening treatment supervised by a dentist.', 90, 'painless', 'Sun', 'https://images.pexels.com/photos/12934843/pexels-photo-12934843.jpeg?auto=compress&cs=tinysrgb&h=650&w=940'),
  ('dental-implants', 'زراعة الأسنان', 'Dental Implants', 'تعويض الأسنان المفقودة بخيارات زراعة مناسبة للحالة.', 'Replace missing teeth with implant options tailored to the patient.', null, 'mild', 'Anchor', 'https://images.pexels.com/photos/6812463/pexels-photo-6812463.jpeg?auto=compress&cs=tinysrgb&h=650&w=940'),
  ('orthodontics', 'تقويم الأسنان', 'Orthodontics', 'خطط تقويم للأسنان والفكين للأطفال والبالغين.', 'Orthodontic treatment plans for children and adults.', null, 'mild', 'AlignHorizontalJustifyCenter', 'https://images.pexels.com/photos/7665702/pexels-photo-7665702.jpeg?auto=compress&cs=tinysrgb&h=650&w=940'),
  ('root-canal', 'علاج الجذور وحشو العصب', 'Root Canal Treatment', 'علاج جذور الأسنان مع التركيز على الراحة والحفاظ على السن.', 'Root canal care focused on comfort and preserving the natural tooth.', 90, 'moderate', 'ShieldCheck', 'https://images.pexels.com/photos/5355834/pexels-photo-5355834.jpeg?auto=compress&cs=tinysrgb&h=650&w=940'),
  ('cosmetic-dentistry', 'تجميل الأسنان', 'Cosmetic Dentistry', 'خيارات تجميلية لتحسين مظهر الابتسامة.', 'Cosmetic options to improve the appearance of your smile.', null, 'painless', 'Star', 'https://images.pexels.com/photos/3946837/pexels-photo-3946837.jpeg?auto=compress&cs=tinysrgb&h=650&w=940')
on conflict (slug) do nothing;

insert into public.doctors (slug, name_ar, name_en, specialty_ar, specialty_en, bio_ar, bio_en, years_experience, image_url) values
  ('dr-mariam-ahmed', 'د. مريم أحمد', 'Dr. Mariam Ahmed', 'تجميل وعلاج الأسنان', 'Cosmetic & Restorative Dentistry', 'تقدم خطط علاج مخصصة وتشرح خطوات العلاج للمريض.', 'Creates personalized treatment plans and explains every step of care.', 12, 'https://images.pexels.com/photos/37272329/pexels-photo-37272329/free-photo-of-portrait-of-confident-female-doctor-with-hijab.png?auto=compress&cs=tinysrgb&w=1000'),
  ('dr-omar-hassan', 'د. عمر حسن', 'Dr. Omar Hassan', 'زراعة الأسنان وجراحة الفم', 'Dental Implants & Oral Surgery', 'يقدم خيارات واضحة مع اهتمام بالتشخيص وراحة المريض.', 'Offers clear treatment options with attention to diagnosis and comfort.', 14, 'https://images.pexels.com/photos/37272298/pexels-photo-37272298/free-photo-of-professional-doctor-portrait-in-white-coat.jpeg?auto=compress&cs=tinysrgb&w=1000'),
  ('dr-nour-ali', 'د. نور علي', 'Dr. Nour Ali', 'تقويم الأسنان والفكين', 'Orthodontics & Clear Aligners', 'تساعد الأطفال والبالغين على اختيار خطة التقويم المناسبة.', 'Helps children and adults choose the right orthodontic plan.', 9, 'https://images.pexels.com/photos/32254660/pexels-photo-32254660/free-photo-of-young-female-doctor-holding-medical-book.jpeg?auto=compress&cs=tinysrgb&w=1000'),
  ('dr-youssef-mahmoud', 'د. يوسف محمود', 'Dr. Youssef Mahmoud', 'علاج الجذور وحشو العصب', 'Endodontics & Root Canal Therapy', 'يركز على الحفاظ على الأسنان الطبيعية وشرح خيارات العلاج.', 'Focuses on preserving natural teeth and explaining treatment options.', 11, 'https://images.pexels.com/photos/37407191/pexels-photo-37407191/free-photo-of-confident-male-doctor-in-white-coat.jpeg?auto=compress&cs=tinysrgb&w=1000')
on conflict (slug) do nothing;

create index if not exists appointments_created_at_idx on public.appointments (created_at desc);
create index if not exists appointments_date_status_idx on public.appointments (appointment_date, status);
create index if not exists contact_messages_created_at_idx on public.contact_messages (created_at desc);
