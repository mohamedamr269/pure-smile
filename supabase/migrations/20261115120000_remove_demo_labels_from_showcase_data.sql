-- Remove the visible DEMO marker from the seeded showcase while retaining
-- clear wording that fictional profiles and sample operational records are illustrative.
begin;
set local lock_timeout = '10s';
set local statement_timeout = '60s';

update public.doctors
   set name_ar = regexp_replace(name_ar, '^\[DEMO\] ', ''),
       name_en = regexp_replace(name_en, '^\[DEMO\] ', ''),
       bio_ar = 'الاسم والصورة للتوضيح فقط ولا يمثلان طبيبًا حقيقيًا في العيادة.',
       bio_en = 'Illustrative fictional profile and licensed stock portrait; not an actual clinic clinician.',
       image_url = case slug
         when 'dr-demo-05' then 'https://images.pexels.com/photos/5722163/pexels-photo-5722163.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-demo-06' then 'https://images.pexels.com/photos/35914331/pexels-photo-35914331/free-photo-of-confident-female-doctor-in-white-coat.jpeg?auto=compress&cs=tinysrgb&w=1000'
         when 'dr-demo-09' then 'https://images.pexels.com/photos/19438566/pexels-photo-19438566.jpeg?auto=compress&cs=tinysrgb&w=1000'
         else image_url
       end
 where name_ar like '[DEMO] %'
    or name_en like '[DEMO] %'
    or slug in ('dr-demo-05', 'dr-demo-06');

update public.services
   set description_ar = regexp_replace(description_ar, '^DEMO — ?', ''),
       description_en = regexp_replace(description_en, '^DEMO — ?', '')
 where description_ar like 'DEMO —%'
    or description_en like 'DEMO —%';

update public.patient_records
   set full_name = regexp_replace(full_name, '^\[DEMO\] ', 'Sample — '),
       email = regexp_replace(email, '^demo\.', 'sample.')
 where email like 'demo.patient%@example.invalid'
   and full_name like '[DEMO] %';

update public.appointments
   set full_name = regexp_replace(full_name, '^\[DEMO\] ', 'Sample — '),
       notes = regexp_replace(notes, '^\[DEMO\] ', 'Sample — '),
       email = regexp_replace(email, '^demo\.', 'sample.')
 where notes like '[DEMO] Synthetic showcase appointment%';

update public.feedback_submissions
   set patient_name = regexp_replace(patient_name, '^\[DEMO\] ', 'Sample — '),
       free_text = regexp_replace(free_text, '^\[DEMO\] ', 'Sample — '),
       patient_email = regexp_replace(patient_email, '^demo\.', 'sample.'),
       answers = case
         when answers ->> 'liked_most' like '[DEMO] %'
           then jsonb_set(answers, '{liked_most}', to_jsonb(regexp_replace(answers ->> 'liked_most', '^\[DEMO\] ', 'Sample — ')))
         else answers
       end
 where patient_phone like '+201500009%'
   and (patient_name like '[DEMO] %' or free_text like '[DEMO] %' or answers ->> 'liked_most' like '[DEMO] %');

update public.feedback_analysis
   set issue_summary = regexp_replace(issue_summary, '^\[DEMO\] ', 'Sample — ')
 where issue_summary like '[DEMO] Synthetic positive feedback%';

update public.clinic_finance_entries
   set description = regexp_replace(description, '^\[DEMO\] ', 'Sample — ')
 where description like '[DEMO] %';

update public.clinic_info
   set phone = '+20 10 18418390',
       whatsapp = '201018418390',
       updated_at = now()
 where id = 1
   and (phone = '01558629998' or whatsapp = '201558629998');

update public.appointment_notifications
   set last_reason = 'sample_data_not_sent'
 where last_reason = 'demo_data_not_sent';

commit;
