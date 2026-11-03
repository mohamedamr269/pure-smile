-- Public clinic information and published FAQs (issue #64).
--
-- The public discovery API (`supabase/functions/public-clinic-api`) reads
-- these tables through the anon role, so RLS — not the handler — decides what
-- is published: only `is_published` rows are ever visible to it. Doctors,
-- services, and eligibility already live in the public catalog tables; this
-- migration adds the two missing published surfaces:
--
--   * `clinic_info` — one singleton row (id = 1) with the clinic's public
--     contact/location details. Operators publish it (is_published) or take
--     the API's clinic endpoint offline entirely; unpublished is the safe
--     default for content that has not been proofread.
--   * `faqs` — individually published bilingual entries, ordered by
--     `display_order`.

-- ---------------------------------------------------------------------------
-- Clinic info: exactly one row, never more.
-- `working_hours` is an array of {day, dayEn, time, timeEn} display strings —
-- presentation data, not a schedule source of truth (doctor availability is).
-- ---------------------------------------------------------------------------
create table if not exists public.clinic_info (
  id smallint primary key default 1 check (id = 1),
  name text not null,
  name_en text not null,
  tagline text not null default '',
  tagline_en text not null default '',
  phone text not null check (length(btrim(phone)) between 5 and 32),
  whatsapp text not null check (length(btrim(whatsapp)) between 5 and 32),
  email text not null check (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  address text not null default '',
  address_en text not null default '',
  working_hours jsonb not null default '[]'::jsonb check (jsonb_typeof(working_hours) = 'array'),
  map_embed_url text,
  facebook_url text,
  instagram_url text,
  twitter_url text,
  youtube_url text,
  is_published boolean not null default true,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

alter table public.clinic_info enable row level security;
revoke all on table public.clinic_info from anon, authenticated;
grant select on public.clinic_info to anon, authenticated;

create policy "Public can read published clinic info"
  on public.clinic_info for select
  to anon, authenticated
  using (is_published);

-- ---------------------------------------------------------------------------
-- FAQs: individually published bilingual entries.
-- ---------------------------------------------------------------------------
create table if not exists public.faqs (
  id uuid primary key default gen_random_uuid(),
  question_ar text not null check (length(btrim(question_ar)) between 1 and 500),
  question_en text not null check (length(btrim(question_en)) between 1 and 500),
  answer_ar text not null check (length(btrim(answer_ar)) between 1 and 3000),
  answer_en text not null check (length(btrim(answer_en)) between 1 and 3000),
  -- 0-based display order; smaller comes first.
  display_order integer not null default 0 check (display_order >= 0),
  is_published boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists faqs_published_order_idx
  on public.faqs (is_published, display_order);

alter table public.faqs enable row level security;
revoke all on table public.faqs from anon, authenticated;
grant select on public.faqs to anon, authenticated;

create policy "Public can read published faqs"
  on public.faqs for select
  to anon, authenticated
  using (is_published);

-- ---------------------------------------------------------------------------
-- Seed the published clinic row and starter FAQs (mirrors the static
-- marketing data used by the public pages). Existing rows are never
-- overwritten by a re-applied migration.
-- ---------------------------------------------------------------------------
insert into public.clinic_info (
  id, name, name_en, tagline, tagline_en, phone, whatsapp, email,
  address, address_en, working_hours, map_embed_url,
  facebook_url, instagram_url, twitter_url, youtube_url, is_published
) values (
  1,
  'عيادات بيور سمايل لطب الأسنان',
  'Pure Smile Dental Clinics',
  'ابتسامتك تبدأ من هنا',
  'Your smile starts here',
  '01558629998',
  '201558629998',
  'hello@clinicconnect.eg',
  'شارع التسعين، التجمع الخامس، القاهرة الجديدة، مصر',
  '90th Street, Fifth Settlement, New Cairo, Egypt',
  '[{"day":"السبت – الخميس","dayEn":"Saturday – Thursday","time":"10:00 ص – 10:00 م","timeEn":"10:00 AM – 10:00 PM"},{"day":"الجمعة","dayEn":"Friday","time":"مواعيد بالحجز","timeEn":"By appointment"}]'::jsonb,
  'https://maps.google.com/maps?q=New%20Cairo%2C%20Egypt&t=&z=13&ie=UTF8&iwloc=&output=embed',
  'https://www.facebook.com/PureSmileTestv01',
  'https://www.instagram.com/',
  'https://twitter.com',
  'https://youtube.com',
  true
) on conflict (id) do nothing;

insert into public.faqs (question_ar, question_en, answer_ar, answer_en, display_order, is_published) values
  ('هل يمكنني الحجز أو تغيير موعدي إلكترونياً؟',
   'Can I book or change my appointment online?',
   'نعم، يمكنك اختيار الطبيب والخدمة والموعد من الموقع مباشرة، وستجد رابطاً في بريدك الإلكتروني لتأكيد التفاصيل أو التغيير قبل الموعد.',
   'Yes. Choose a doctor, service, and time on the website directly. A self-service link in your e-mail lets you confirm details or make changes before the visit.',
   0, true),
  ('كم تستغرق الزيارة؟',
   'How long does a visit take?',
   'تعتمد المدة على الخدمات المختارة ضمن الزيارة نفسها، ويعرض الموقع أوقات الحجز المتاحة بناءً على الوقت المطلوب لكل خدمة.',
   'It depends on the services included in the same visit. The website shows the bookable times based on how long each service takes.',
   1, true),
  ('هل يوجد حجز عاجل؟',
   'Do you take urgent cases?',
   'للحالات الطارئة يُرجى الاتصال بالعيادة مباشرة؛ الحجز الإلكتروني مخصص للمواعيد المنتظمة التزاماً بموعد لا يقل عن ساعتين قبل الزيارة.',
   'For urgent cases please call the clinic directly. Online booking covers regular appointments with at least a two-hour lead time.',
   2, true),
  ('ما هي مواعيد العمل؟',
   'What are the clinic working hours?',
   'نستقبل المرضى من السبت إلى الخميس 10:00 ص – 10:00 م، وأيام الجمعة بالحجز المسبق؛ التفاصيل المحدثة تظهر بجانب معلومات التواصل في الموقع.',
   'We welcome patients Saturday through Thursday, 10:00 AM – 10:00 PM; Fridays by appointment. Current details appear with the contact information on the website.',
   3, true)
on conflict do nothing;
