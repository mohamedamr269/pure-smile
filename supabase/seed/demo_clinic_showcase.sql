-- Pure Smile showcase data. Safe to rerun; this only adds/updates catalog
-- records and inserts stable sample rows that remain clearly marked as illustrative.
-- This script intentionally does not touch auth.users, staff_members,
-- staff_roles, or any real patient/appointment/finance/feedback rows.
--
-- IMPORTANT: this is synthetic showcase data, not clinic-approved prices,
-- real clinicians, real patients, real consent, or actual message delivery.

begin;
set local lock_timeout = '10s';
set local statement_timeout = '90s';

-- Published Egyptian clinic price lists were used only as market references.
-- The website/database descriptions keep prices clearly marked as indicative.
update public.services as s
   set duration_minutes = v.duration,
       buffer_minutes = v.buffer,
       price_egp = v.price,
       name_ar = case when v.slug = 'orthodontics' then 'استشارة تقويم الأسنان' else s.name_ar end,
       name_en = case when v.slug = 'orthodontics' then 'Orthodontic consultation' else s.name_en end,
       description_ar = 'سعر ومدة استرشاديان للعرض فقط، وليسا سعرًا أو خطة علاج معتمدة من العيادة. تُحدد الخطة النهائية بعد الكشف.'
                       || case when v.slug = 'orthodontics' then ' السعر للاستشارة الأولية فقط، وليس تكلفة التقويم.' else '' end,
       description_en = 'Indicative display price and duration only; not a clinic-approved fee or treatment plan. Final treatment is quoted after examination.'
                       || case when v.slug = 'orthodontics' then ' This is for an initial consultation only, not the cost of braces.' else '' end
  from (values
    ('cosmetic-dentistry', 30, 5, 5000::numeric),
    ('dental-checkup', 25, 5, 800::numeric),
    ('dental-fillings', 45, 10, 2000::numeric),
    ('dental-implants', 90, 15, 12000::numeric),
    ('gum-treatment', 45, 10, 2500::numeric),
    ('orthodontics', 30, 5, 800::numeric),
    ('pediatric-dentistry', 30, 5, 800::numeric),
    ('root-canal', 90, 15, 3500::numeric),
    ('teeth-cleaning', 45, 10, 1500::numeric),
    ('teeth-whitening', 90, 10, 8000::numeric)
  ) as v(slug, duration, buffer, price)
 where s.slug = v.slug;

-- Fictional profiles and licensed illustrative stock portraits. The bios
-- clarify that these do not represent actual clinicians.
update public.doctors as d
   set name_ar = regexp_replace(d.name_ar, '^\[DEMO\] ', ''),
       name_en = regexp_replace(d.name_en, '^\[DEMO\] ', ''),
       bio_ar = 'الاسم والصورة للتوضيح فقط ولا يمثلان طبيبًا حقيقيًا في العيادة.',
       bio_en = 'Illustrative profile — this fictional name and licensed illustrative stock portrait do not represent an actual clinic clinician.',
       years_experience = null,
       image_url = case d.slug
         when 'dr-demo-05' then 'https://images.pexels.com/photos/5722163/pexels-photo-5722163.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-demo-06' then 'https://images.pexels.com/photos/35914331/pexels-photo-35914331/free-photo-of-confident-female-doctor-in-white-coat.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-demo-07' then 'https://images.pexels.com/photos/6762862/pexels-photo-6762862.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-demo-08' then 'https://images.pexels.com/photos/15752232/pexels-photo-15752232.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-demo-09' then 'https://images.pexels.com/photos/19438566/pexels-photo-19438566.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-demo-10' then 'https://images.pexels.com/photos/32254660/pexels-photo-32254660/free-photo-of-young-female-doctor-holding-medical-book.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-mariam-ahmed' then 'https://images.pexels.com/photos/37272329/pexels-photo-37272329/free-photo-of-portrait-of-confident-female-doctor-with-hijab.png?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-nour-ali' then 'https://images.pexels.com/photos/32254660/pexels-photo-32254660/free-photo-of-young-female-doctor-holding-medical-book.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-omar-hassan' then 'https://images.pexels.com/photos/37272298/pexels-photo-37272298/free-photo-of-professional-doctor-portrait-in-white-coat.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-youssef-mahmoud' then 'https://images.pexels.com/photos/37407191/pexels-photo-37407191/free-photo-of-confident-male-doctor-in-white-coat.jpeg?auto=compress&cs=tinysrgb&w=1000'
         else d.image_url
       end;

-- Give every demo doctor a clinically plausible service set. Base prices are
-- inherited unless the explicit doctor-specific demo override below applies.
insert into public.doctor_services (doctor_slug, service_slug)
select mapping.doctor_slug, mapping.service_slug
  from (values
    ('dr-demo-05','dental-checkup'), ('dr-demo-05','dental-fillings'), ('dr-demo-05','teeth-cleaning'), ('dr-demo-05','gum-treatment'),
    ('dr-demo-06','dental-checkup'), ('dr-demo-06','teeth-cleaning'), ('dr-demo-06','gum-treatment'),
    ('dr-demo-07','dental-checkup'), ('dr-demo-07','pediatric-dentistry'), ('dr-demo-07','dental-fillings'),
    ('dr-demo-08','dental-checkup'), ('dr-demo-08','cosmetic-dentistry'), ('dr-demo-08','dental-fillings'), ('dr-demo-08','teeth-whitening'),
    ('dr-demo-09','dental-checkup'), ('dr-demo-09','dental-implants'), ('dr-demo-09','gum-treatment'),
    ('dr-demo-10','dental-checkup'), ('dr-demo-10','teeth-cleaning'), ('dr-demo-10','dental-fillings'), ('dr-demo-10','pediatric-dentistry'),
    ('dr-mariam-ahmed','dental-checkup'), ('dr-mariam-ahmed','cosmetic-dentistry'), ('dr-mariam-ahmed','dental-fillings'), ('dr-mariam-ahmed','teeth-cleaning'), ('dr-mariam-ahmed','teeth-whitening'),
    ('dr-nour-ali','dental-checkup'), ('dr-nour-ali','orthodontics'),
    ('dr-omar-hassan','dental-checkup'), ('dr-omar-hassan','dental-implants'), ('dr-omar-hassan','cosmetic-dentistry'),
    ('dr-youssef-mahmoud','dental-checkup'), ('dr-youssef-mahmoud','dental-fillings'), ('dr-youssef-mahmoud','root-canal')
  ) as mapping(doctor_slug, service_slug)
on conflict (doctor_slug, service_slug) do nothing;

update public.doctor_services set price_egp = 1600 where doctor_slug = 'dr-mariam-ahmed' and service_slug = 'teeth-cleaning';
update public.doctor_services set price_egp = 5500 where doctor_slug = 'dr-mariam-ahmed' and service_slug = 'cosmetic-dentistry';
update public.doctor_services set price_egp = 8500 where doctor_slug = 'dr-mariam-ahmed' and service_slug = 'teeth-whitening';
update public.doctor_services set price_egp = 900 where doctor_slug = 'dr-nour-ali' and service_slug = 'orthodontics';
update public.doctor_services set price_egp = 13500 where doctor_slug = 'dr-omar-hassan' and service_slug = 'dental-implants';
update public.doctor_services set price_egp = 4000 where doctor_slug = 'dr-youssef-mahmoud' and service_slug = 'root-canal';
update public.doctor_services set price_egp = 2800 where doctor_slug = 'dr-demo-06' and service_slug = 'gum-treatment';

-- Add weekly schedules only for demo doctors that have no schedule yet.
insert into public.doctor_weekly_hours (doctor_slug, weekday, starts_at_local, ends_at_local)
select s.doctor_slug, s.weekday, time '10:00', time '18:00'
  from (values
    ('dr-demo-06',0), ('dr-demo-06',2), ('dr-demo-06',4),
    ('dr-demo-07',0), ('dr-demo-07',3), ('dr-demo-07',5),
    ('dr-demo-08',1), ('dr-demo-08',3), ('dr-demo-08',6),
    ('dr-demo-09',0), ('dr-demo-09',2), ('dr-demo-09',4)
  ) as s(doctor_slug, weekday)
 where not exists (
   select 1 from public.doctor_weekly_hours w
    where w.doctor_slug = s.doctor_slug and w.weekday = s.weekday
  )
on conflict (doctor_slug, weekday, starts_at_local, ends_at_local) do nothing;

-- Stable synthetic patient identities. The .invalid domain and Sample prefix
-- prevent accidental use as real contact details.
insert into public.patient_records (id, full_name, phone, email) values
 ('60000000-0000-4000-8000-000000000001','Sample — Nour El-Din','+201500009001','sample.patient01@example.invalid'),
 ('60000000-0000-4000-8000-000000000002','Sample — Salma Adel','+201500009002','sample.patient02@example.invalid'),
 ('60000000-0000-4000-8000-000000000003','Sample — Karim Hany','+201500009003','sample.patient03@example.invalid'),
 ('60000000-0000-4000-8000-000000000004','Sample — Farida Samir','+201500009004','sample.patient04@example.invalid'),
 ('60000000-0000-4000-8000-000000000005','Sample — Omar Tarek','+201500009005','sample.patient05@example.invalid'),
 ('60000000-0000-4000-8000-000000000006','Sample — Layla Mostafa','+201500009006','sample.patient06@example.invalid'),
 ('60000000-0000-4000-8000-000000000007','Sample — Yassin Mahmoud','+201500009007','sample.patient07@example.invalid'),
 ('60000000-0000-4000-8000-000000000008','Sample — Jana Ashraf','+201500009008','sample.patient08@example.invalid'),
 ('60000000-0000-4000-8000-000000000009','Sample — Adam Fathy','+201500009009','sample.patient09@example.invalid'),
 ('60000000-0000-4000-8000-000000000010','Sample — Malak Sherif','+201500009010','sample.patient10@example.invalid'),
 ('60000000-0000-4000-8000-000000000011','Sample — Seif Ibrahim','+201500009011','sample.patient11@example.invalid'),
 ('60000000-0000-4000-8000-000000000012','Sample — Hala Mostafa','+201500009012','sample.patient12@example.invalid'),
 ('60000000-0000-4000-8000-000000000013','Sample — Ziad Ahmed','+201500009013','sample.patient13@example.invalid'),
 ('60000000-0000-4000-8000-000000000014','Sample — Malek Nabil','+201500009014','sample.patient14@example.invalid'),
 ('60000000-0000-4000-8000-000000000015','Sample — Dina Wael','+201500009015','sample.patient15@example.invalid'),
 ('60000000-0000-4000-8000-000000000016','Sample — Farah Emad','+201500009016','sample.patient16@example.invalid'),
 ('60000000-0000-4000-8000-000000000017','Sample — Amir Mostafa','+201500009017','sample.patient17@example.invalid'),
 ('60000000-0000-4000-8000-000000000018','Sample — Nada Ashraf','+201500009018','sample.patient18@example.invalid'),
 ('60000000-0000-4000-8000-000000000019','Sample — Youssef Adel','+201500009019','sample.patient19@example.invalid'),
 ('60000000-0000-4000-8000-000000000020','Sample — Mariam Sameh','+201500009020','sample.patient20@example.invalid'),
 ('60000000-0000-4000-8000-000000000021','Sample — Talia Hossam','+201500009021','sample.patient21@example.invalid'),
 ('60000000-0000-4000-8000-000000000022','Sample — Hassan Ashraf','+201500009022','sample.patient22@example.invalid'),
 ('60000000-0000-4000-8000-000000000023','Sample — Laila Nader','+201500009023','sample.patient23@example.invalid'),
 ('60000000-0000-4000-8000-000000000024','Sample — Amr Kamal','+201500009024','sample.patient24@example.invalid')
on conflict (id) do nothing;

-- Synthetic visits: 16 historical (12 completed, 4 cancelled) and 8 future
-- confirmed bookings across the doctors. Upcoming bookings deliberately
-- appear in availability and all staff analytics as requested.
create temporary table demo_showcase_visits (
  appointment_id uuid primary key,
  patient_id uuid not null,
  doctor_slug text not null,
  visit_date date not null,
  local_time time not null,
  status text not null,
  service_slugs text[] not null,
  created_at timestamptz not null
) on commit drop;

insert into demo_showcase_visits values
 ('70000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001','dr-mariam-ahmed','2026-09-02','10:00','completed',array['teeth-cleaning'],'2026-08-28 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000002','60000000-0000-4000-8000-000000000002','dr-omar-hassan','2026-09-05','11:00','completed',array['dental-implants'],'2026-09-01 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000003','60000000-0000-4000-8000-000000000003','dr-nour-ali','2026-09-09','12:00','completed',array['orthodontics'],'2026-09-04 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000004','60000000-0000-4000-8000-000000000004','dr-youssef-mahmoud','2026-09-12','13:00','completed',array['root-canal'],'2026-09-08 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000005','60000000-0000-4000-8000-000000000005','dr-demo-06','2026-09-17','10:00','completed',array['gum-treatment'],'2026-09-12 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000006','60000000-0000-4000-8000-000000000006','dr-demo-05','2026-10-01','11:00','completed',array['dental-checkup','dental-fillings'],'2026-09-26 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000007','60000000-0000-4000-8000-000000000007','dr-demo-10','2026-10-10','12:00','completed',array['teeth-cleaning'],'2026-10-05 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000008','60000000-0000-4000-8000-000000000008','dr-demo-08','2026-10-15','13:00','completed',array['cosmetic-dentistry'],'2026-10-10 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000009','60000000-0000-4000-8000-000000000009','dr-demo-07','2026-10-20','11:00','completed',array['pediatric-dentistry'],'2026-10-15 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000010','60000000-0000-4000-8000-000000000010','dr-demo-09','2026-10-29','12:00','completed',array['dental-implants'],'2026-10-24 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000011','60000000-0000-4000-8000-000000000011','dr-mariam-ahmed','2026-11-02','14:00','completed',array['teeth-whitening'],'2026-10-28 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000012','60000000-0000-4000-8000-000000000012','dr-youssef-mahmoud','2026-11-05','14:00','completed',array['dental-fillings'],'2026-10-31 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000013','60000000-0000-4000-8000-000000000013','dr-omar-hassan','2026-11-07','11:00','cancelled',array['dental-implants'],'2026-11-02 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000014','60000000-0000-4000-8000-000000000014','dr-demo-06','2026-11-09','13:00','cancelled',array['gum-treatment'],'2026-11-04 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000015','60000000-0000-4000-8000-000000000015','dr-nour-ali','2026-11-10','12:00','cancelled',array['orthodontics'],'2026-11-05 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000016','60000000-0000-4000-8000-000000000016','dr-demo-07','2026-11-11','11:00','cancelled',array['pediatric-dentistry'],'2026-11-06 10:00:00+03'),
 ('70000000-0000-4000-8000-000000000017','60000000-0000-4000-8000-000000000017','dr-mariam-ahmed','2026-11-30','18:00','confirmed',array['teeth-cleaning'],'2026-11-15 10:00:00+02'),
 ('70000000-0000-4000-8000-000000000018','60000000-0000-4000-8000-000000000018','dr-nour-ali','2026-11-27','13:00','confirmed',array['dental-checkup'],'2026-11-15 10:00:00+02'),
 ('70000000-0000-4000-8000-000000000019','60000000-0000-4000-8000-000000000019','dr-omar-hassan','2026-11-28','11:00','confirmed',array['dental-implants'],'2026-11-15 10:00:00+02'),
 ('70000000-0000-4000-8000-000000000020','60000000-0000-4000-8000-000000000020','dr-youssef-mahmoud','2026-11-29','12:00','confirmed',array['root-canal'],'2026-11-15 10:00:00+02'),
 ('70000000-0000-4000-8000-000000000021','60000000-0000-4000-8000-000000000021','dr-demo-06','2026-11-26','13:00','confirmed',array['gum-treatment'],'2026-11-15 10:00:00+02'),
 ('70000000-0000-4000-8000-000000000022','60000000-0000-4000-8000-000000000022','dr-demo-07','2026-11-25','11:00','confirmed',array['pediatric-dentistry'],'2026-11-15 10:00:00+02'),
 ('70000000-0000-4000-8000-000000000023','60000000-0000-4000-8000-000000000023','dr-demo-08','2026-11-30','12:00','confirmed',array['cosmetic-dentistry'],'2026-11-15 10:00:00+02'),
 ('70000000-0000-4000-8000-000000000024','60000000-0000-4000-8000-000000000024','dr-demo-09','2026-11-24','12:00','confirmed',array['dental-implants'],'2026-11-15 10:00:00+02');

insert into public.appointments (
  id, patient_record_id, full_name, phone, email, service, doctor,
  appointment_date, appointment_time, starts_at, duration_minutes,
  buffer_minutes, status, notes, total_price_egp, created_at
)
select v.appointment_id, v.patient_id, p.full_name, p.phone, p.email,
       v.service_slugs[1], v.doctor_slug, v.visit_date,
       to_char(v.local_time, 'HH24:MI'),
       ((v.visit_date + v.local_time) at time zone 'Africa/Cairo'),
       totals.duration, totals.buffer, v.status,
       'Sample — Synthetic showcase appointment; not a real patient or booking.',
       totals.price, v.created_at
  from demo_showcase_visits v
  join public.patient_records p on p.id = v.patient_id
  cross join lateral (
    select sum(s.duration_minutes)::integer as duration,
           sum(s.buffer_minutes)::integer as buffer,
           sum(coalesce(ds.price_egp, s.price_egp))::numeric(12,2) as price
      from unnest(v.service_slugs) as selected(service_slug)
      join public.services s on s.slug = selected.service_slug
      join public.doctor_services ds on ds.doctor_slug = v.doctor_slug and ds.service_slug = s.slug
  ) totals
on conflict (id) do nothing;

-- Preserve per-service durations, buffers, and price snapshots at booking
-- time for the synthetic multi-service and single-service records.
insert into public.appointment_services (appointment_id, service, position, duration_minutes, buffer_minutes, price_egp)
select v.appointment_id, selected.service_slug, selected.position - 1,
       s.duration_minutes, s.buffer_minutes, coalesce(ds.price_egp, s.price_egp)
  from demo_showcase_visits v
  cross join lateral unnest(v.service_slugs) with ordinality as selected(service_slug, position)
  join public.services s on s.slug = selected.service_slug
  join public.doctor_services ds on ds.doctor_slug = v.doctor_slug and ds.service_slug = s.slug
on conflict (appointment_id, service) do nothing;

-- Never leave sample reminder/feedback rows claimable by the n8n delivery job.
insert into public.appointment_notifications (appointment_id, type, scheduled_for, status, last_reason)
select v.appointment_id, kind.type,
       case when kind.type = 'reminder' then a.starts_at - interval '2 hours'
            else a.ends_at + interval '2 hours' end,
       'cancelled', 'sample_data_not_sent'
  from demo_showcase_visits v
  join public.appointments a on a.id = v.appointment_id
 cross join (values ('reminder'), ('feedback_request')) as kind(type)
on conflict (appointment_id, type) do update
  set status = 'cancelled', sent_at = null, claimed_at = null,
      next_retry_at = null, last_reason = 'sample_data_not_sent', updated_at = now();

-- Add six synthetic analyzed feedback entries from completed visits only.
-- These are direct database demo rows; no feedback-analysis webhook is called.
with feedback_seed as (
  select v.appointment_id, v.patient_id, p.full_name, p.phone, p.email,
         v.doctor_slug, v.service_slugs[1] as service_slug, v.visit_date,
         (row_number() over (order by v.visit_date))::integer as seq
    from demo_showcase_visits v
    join public.patient_records p on p.id = v.patient_id
   where v.status = 'completed'
     and v.appointment_id in (
       '70000000-0000-4000-8000-000000000001'::uuid,
       '70000000-0000-4000-8000-000000000003'::uuid,
       '70000000-0000-4000-8000-000000000005'::uuid,
       '70000000-0000-4000-8000-000000000008'::uuid,
       '70000000-0000-4000-8000-000000000010'::uuid,
       '70000000-0000-4000-8000-000000000011'::uuid
     )
), inserted_feedback as (
  insert into public.feedback_submissions (
    submission_token_hash, patient_name, patient_phone, patient_email,
    language, service_slug, doctor_slug, visit_date, answers,
    contact_requested, free_text, overall_rating, consented_at, processing_status
  )
  select encode(extensions.digest('pure-smile-demo-feedback-' || seq::text, 'sha256'), 'hex'),
         'Sample — ' || full_name, phone, email, 'en', service_slug, doctor_slug,
         visit_date,
         '{"staff_satisfaction":"very_satisfied","waiting_time":"good","cleanliness":"excellent","doctor_clear_helpful":"yes_absolutely","recommend":"definitely","contact_requested":false,"liked_most":"Sample — Friendly service and clear explanation."}'::jsonb,
         false, 'Sample — Synthetic feedback for dashboard demonstration; no patient submitted this.',
         case when seq % 3 = 0 then 4 else 5 end,
         now(), 'analyzed'
    from feedback_seed
  on conflict (submission_token_hash) do update
    set processing_status = 'analyzed'
  returning id, feedback_code, patient_name
)
insert into public.feedback_analysis (
  feedback_submission_id, feedback_code, sentiment_score,
  satisfaction_label, issue_categories, issue_summary, severity
)
select id, feedback_code, 0.94, 'positive', '{}'::text[],
       'Sample — Synthetic positive feedback example for analytics only.', 'none'
  from inserted_feedback
on conflict (feedback_submission_id) do update
  set sentiment_score = excluded.sentiment_score,
      satisfaction_label = excluded.satisfaction_label,
      issue_categories = excluded.issue_categories,
      issue_summary = excluded.issue_summary,
      severity = excluded.severity,
      analyzed_at = now();

-- Synthetic ledger examples. They are clearly labeled and never represent
-- collected real revenue or real clinic expenses.
insert into public.clinic_finance_entries (kind, amount, entry_date, category, description, appointment_id)
select seed.kind, seed.amount, seed.entry_date, seed.category, 'Sample — ' || seed.description, seed.appointment_id
  from (values
    ('revenue', 800::numeric, date '2026-09-02', 'consultation', 'sample collected visit', '70000000-0000-4000-8000-000000000001'::uuid),
    ('revenue', 12000::numeric, date '2026-09-05', 'dental-implants', 'sample treatment payment', '70000000-0000-4000-8000-000000000002'::uuid),
    ('revenue', 800::numeric, date '2026-09-09', 'orthodontic-consultation', 'sample consultation payment', '70000000-0000-4000-8000-000000000003'::uuid),
    ('revenue', 2800::numeric, date '2026-09-17', 'gum-treatment', 'sample treatment payment', '70000000-0000-4000-8000-000000000005'::uuid),
    ('revenue', 2800::numeric, date '2026-10-01', 'dental-fillings', 'sample multi-service visit payment', '70000000-0000-4000-8000-000000000006'::uuid),
    ('revenue', 5000::numeric, date '2026-10-15', 'cosmetic-dentistry', 'sample treatment payment', '70000000-0000-4000-8000-000000000008'::uuid),
    ('revenue', 12000::numeric, date '2026-10-29', 'dental-implants', 'sample treatment payment', '70000000-0000-4000-8000-000000000010'::uuid),
    ('revenue', 8000::numeric, date '2026-11-02', 'teeth-whitening', 'sample treatment payment', '70000000-0000-4000-8000-000000000011'::uuid),
    ('expense', 1800::numeric, date '2026-09-03', 'supplies', 'sample dental supplies cost', null::uuid),
    ('expense', 1250::numeric, date '2026-09-21', 'utilities', 'sample utilities cost', null::uuid),
    ('expense', 3400::numeric, date '2026-10-12', 'supplies', 'sample clinic materials cost', null::uuid),
    ('expense', 2200::numeric, date '2026-11-01', 'maintenance', 'sample equipment maintenance cost', null::uuid)
  ) as seed(kind, amount, entry_date, category, description, appointment_id)
 where not exists (
   select 1 from public.clinic_finance_entries existing
    where existing.description = 'Sample — ' || seed.description
      and existing.entry_date = seed.entry_date
  );

commit;
