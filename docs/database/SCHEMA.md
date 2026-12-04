# Database schema and data dictionary

> Derived from the ordered migrations in `supabase/migrations/`; it is not introspected from the deployed Supabase project. Compare it with the target environment before treating it as a verified physical schema. Supabase-managed `auth.users` and platform tables are external to this application inventory.

The repository declares **34 public tables**. This inventory includes initial columns and additive `ADD COLUMN` migrations. Defaults, full checks, indexes, triggers, foreign-key actions, grants, Row Level Security, and RPC contracts remain defined in the linked SQL migrations.

## Logical groups

- **Core booking/catalog:** appointments, itemized appointment services, doctors, services, doctor eligibility, schedules, and self-service access tokens.
- **Patient operations:** patient records, candidate reviews, contact logs, notes, waitlist, feedback, and feedback analysis.
- **Payments and finance:** deposit review, quote snapshots, disruption reconciliation, and finance ledger.
- **Integration and security:** notifications, webhook events, verification sessions, rate limits, idempotency records, and audits.

## `public.appointments`

Source: [`20261020175522_create_appointments_table.sql`](../../supabase/migrations/20261020175522_create_appointments_table.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `full_name` | `text` | — |
| `phone` | `text` | — |
| `email` | `text` | — |
| `service` | `text` | — |
| `doctor` | `text` | — |
| `appointment_date` | `date` | — |
| `appointment_time` | `text` | — |
| `notes` | `text` | — |
| `status` | `text` | — |
| `created_at` | `timestamptz` | — |
| `starts_at` | `timestamptz` | — |
| `duration_minutes` | `integer` | — |
| `buffer_minutes` | `integer` | — |
| `needs_reconciliation` | `boolean` | — |
| `ends_at` | `timestamptz` | — |
| `patient_record_id` | `uuid` | FK → `patient_records.id` |
| `booking_reference` | `text` | — |
| `total_price_egp` | `numeric(12, 2)` | — |
| `reschedule_count` | `integer` | — |
| `disruption_cycle_id` | `uuid` | — |
| `deposit_payment_state` | `text` | — |
| `deposit_amount_egp` | `numeric(12,2)` | — |
| `deposit_due_at` | `timestamptz` | — |
| `payment_method_name_snapshot` | `text` | — |
| `payment_method_account_snapshot` | `text` | — |
| `payment_instructions_ar_snapshot` | `text` | — |
| `payment_instructions_en_snapshot` | `text` | — |
| `deposit_payment_cycle_id` | `uuid` | — |
| `deposit_paused_due_at` | `timestamptz` | — |
| `deposit_total_required_egp` | `numeric(12,2)` | — |
| `deposit_credit_applied_egp` | `numeric(12,2)` | — |
| `deposit_unapplied_credit_egp` | `numeric(12,2)` | — |

## `public.services`

Source: [`20261021160544_clinic_catalog_and_secure_submissions.sql`](../../supabase/migrations/20261021160544_clinic_catalog_and_secure_submissions.sql).

| Column | Type | Key |
|---|---|---|
| `slug` | `text` | PK |
| `name_ar` | `text` | — |
| `name_en` | `text` | — |
| `description_ar` | `text` | — |
| `description_en` | `text` | — |
| `duration_minutes` | `integer` | — |
| `pain_level` | `text` | — |
| `icon` | `text` | — |
| `image_url` | `text` | — |
| `is_active` | `boolean` | — |
| `created_at` | `timestamptz` | — |
| `buffer_minutes` | `integer` | — |
| `price_egp` | `numeric(12, 2)` | — |
| `deposit_percentage` | `numeric(5, 2)` | — |

## `public.doctors`

Source: [`20261021160544_clinic_catalog_and_secure_submissions.sql`](../../supabase/migrations/20261021160544_clinic_catalog_and_secure_submissions.sql).

| Column | Type | Key |
|---|---|---|
| `slug` | `text` | PK |
| `name_ar` | `text` | — |
| `name_en` | `text` | — |
| `specialty_ar` | `text` | — |
| `specialty_en` | `text` | — |
| `bio_ar` | `text` | — |
| `bio_en` | `text` | — |
| `years_experience` | `smallint` | — |
| `image_url` | `text` | — |
| `is_active` | `boolean` | — |
| `created_at` | `timestamptz` | — |

## `public.contact_messages`

Source: [`20261021160544_clinic_catalog_and_secure_submissions.sql`](../../supabase/migrations/20261021160544_clinic_catalog_and_secure_submissions.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `full_name` | `text` | — |
| `email` | `text` | — |
| `message` | `text` | — |
| `status` | `text` | — |
| `created_at` | `timestamptz` | — |

## `public.staff_members`

Source: [`20261027093000_online_booking.sql`](../../supabase/migrations/20261027093000_online_booking.sql).

| Column | Type | Key |
|---|---|---|
| `user_id` | `uuid` | PK |
| `display_name` | `text` | — |
| `is_active` | `boolean` | — |
| `created_at` | `timestamptz` | — |
| `role` | `text` | — |

## `public.doctor_services`

Source: [`20261027093000_online_booking.sql`](../../supabase/migrations/20261027093000_online_booking.sql).

| Column | Type | Key |
|---|---|---|
| `doctor_slug` | `text` | PK |
| `service_slug` | `text` | PK |
| `price_egp` | `numeric(12, 2)` | — |

## `public.doctor_weekly_hours`

Source: [`20261027093000_online_booking.sql`](../../supabase/migrations/20261027093000_online_booking.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `doctor_slug` | `text` | FK → `doctors.slug` |
| `weekday` | `smallint` | — |
| `starts_at_local` | `time` | — |
| `ends_at_local` | `time` | — |

## `public.schedule_exceptions`

Source: [`20261027093000_online_booking.sql`](../../supabase/migrations/20261027093000_online_booking.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `doctor_slug` | `text` | FK → `doctors.slug` |
| `exception_date` | `date` | — |
| `kind` | `text` | — |
| `starts_at_local` | `time` | — |
| `ends_at_local` | `time` | — |
| `reason_ar` | `text` | — |
| `reason_en` | `text` | — |

## `public.appointment_access_tokens`

Source: [`20261027093000_online_booking.sql`](../../supabase/migrations/20261027093000_online_booking.sql).

| Column | Type | Key |
|---|---|---|
| `token_hash` | `text` | PK |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `created_at` | `timestamptz` | — |
| `is_primary` | `boolean` | — |

## `public.patient_records`

Source: [`20261028170000_patient_records.sql`](../../supabase/migrations/20261028170000_patient_records.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `full_name` | `text` | — |
| `phone` | `text` | — |
| `email` | `text` | — |
| `created_at` | `timestamptz` | — |
| `updated_at` | `timestamptz` | — |
| `patient_code` | `text` | — |
| `date_of_birth` | `date` | — |
| `gender` | `text` | — |

## `public.patient_candidate_reviews`

Source: [`20261028170000_patient_records.sql`](../../supabase/migrations/20261028170000_patient_records.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `patient_record_id` | `uuid` | FK → `patient_records.id` |
| `candidate_patient_record_id` | `uuid` | FK → `patient_records.id` |
| `status` | `text` | — |
| `created_at` | `timestamptz` | — |
| `resolved_at` | `timestamptz` | — |
| `resolved_by` | `uuid` | — |

## `public.appointment_notifications`

Source: [`20261031110000_appointment_notification_tracking.sql`](../../supabase/migrations/20261031110000_appointment_notification_tracking.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `type` | `text` | — |
| `scheduled_for` | `timestamptz` | — |
| `status` | `text` | — |
| `sent_at` | `timestamptz` | — |
| `attempt_count` | `integer` | — |
| `next_retry_at` | `timestamptz` | — |
| `last_reason` | `text` | — |
| `claimed_at` | `timestamptz` | — |
| `created_at` | `timestamptz` | — |
| `updated_at` | `timestamptz` | — |
| `provider_message_id` | `text` | — |
| `disruption_cycle_id` | `uuid` | — |
| `self_service_token_hash` | `text` | — |
| `self_service_token_envelope` | `text` | — |
| `deposit_payment_cycle_id` | `uuid` | — |

## `public.appointment_services`

Source: [`20261102100000_multi_service_appointments.sql`](../../supabase/migrations/20261102100000_multi_service_appointments.sql).

| Column | Type | Key |
|---|---|---|
| `appointment_id` | `uuid` | PK |
| `service` | `text` | PK |
| `position` | `integer` | — |
| `duration_minutes` | `integer` | — |
| `buffer_minutes` | `integer` | — |
| `price_egp` | `numeric(12, 2)` | — |
| `deposit_percentage_snapshot` | `numeric(5,2)` | — |
| `deposit_amount_egp` | `numeric(12,2)` | — |

## `public.clinic_finance_entries`

Source: [`20261102120000_clinic_finance_entries.sql`](../../supabase/migrations/20261102120000_clinic_finance_entries.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `kind` | `text` | — |
| `amount` | `numeric(12, 2)` | — |
| `currency` | `text` | — |
| `entry_date` | `date` | — |
| `category` | `text` | — |
| `description` | `text` | — |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `created_by` | `uuid` | — |
| `updated_by` | `uuid` | — |
| `created_at` | `timestamptz` | — |
| `updated_at` | `timestamptz` | — |
| `deposit_payment_cycle_id` | `uuid` | — |

## `public.patient_contact_logs`

Source: [`20261102130000_patient_crm_waitlist_analytics.sql`](../../supabase/migrations/20261102130000_patient_crm_waitlist_analytics.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `patient_record_id` | `uuid` | FK → `patient_records.id` |
| `contact_time` | `timestamptz` | — |
| `channel` | `text` | — |
| `direction` | `text` | — |
| `summary` | `text` | — |
| `staff_id` | `uuid` | — |
| `created_at` | `timestamptz` | — |

## `public.patient_admin_notes`

Source: [`20261102130000_patient_crm_waitlist_analytics.sql`](../../supabase/migrations/20261102130000_patient_crm_waitlist_analytics.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `patient_record_id` | `uuid` | FK → `patient_records.id` |
| `note` | `text` | — |
| `staff_id` | `uuid` | — |
| `created_at` | `timestamptz` | — |

## `public.waitlist_requests`

Source: [`20261102130000_patient_crm_waitlist_analytics.sql`](../../supabase/migrations/20261102130000_patient_crm_waitlist_analytics.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `patient_record_id` | `uuid` | FK → `patient_records.id` |
| `doctor_slug` | `text` | FK → `doctors.slug` |
| `services` | `text[]` | — |
| `preferred_date_start` | `date` | — |
| `preferred_date_end` | `date` | — |
| `preferred_time_of_day` | `text` | — |
| `notes` | `text` | — |
| `status` | `text` | — |
| `offered_slot` | `timestamptz` | — |
| `offered_at` | `timestamptz` | — |
| `offered_by` | `uuid` | — |
| `created_by` | `uuid` | — |
| `created_at` | `timestamptz` | — |
| `updated_at` | `timestamptz` | — |

## `public.clinic_info`

Source: [`20261103120000_public_clinic_info_and_faqs.sql`](../../supabase/migrations/20261103120000_public_clinic_info_and_faqs.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `smallint` | PK |
| `name` | `text` | — |
| `name_en` | `text` | — |
| `tagline` | `text` | — |
| `tagline_en` | `text` | — |
| `phone` | `text` | — |
| `whatsapp` | `text` | — |
| `email` | `text` | — |
| `address` | `text` | — |
| `address_en` | `text` | — |
| `working_hours` | `jsonb` | — |
| `map_embed_url` | `text` | — |
| `facebook_url` | `text` | — |
| `instagram_url` | `text` | — |
| `twitter_url` | `text` | — |
| `youtube_url` | `text` | — |
| `is_published` | `boolean` | — |
| `updated_at` | `timestamptz` | — |
| `created_at` | `timestamptz` | — |
| `payment_method_name` | `text` | — |
| `payment_method_account` | `text` | — |
| `payment_instructions_ar` | `text` | — |
| `payment_instructions_en` | `text` | — |

## `public.faqs`

Source: [`20261103120000_public_clinic_info_and_faqs.sql`](../../supabase/migrations/20261103120000_public_clinic_info_and_faqs.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `question_ar` | `text` | — |
| `question_en` | `text` | — |
| `answer_ar` | `text` | — |
| `answer_en` | `text` | — |
| `display_order` | `integer` | — |
| `is_published` | `boolean` | — |
| `created_at` | `timestamptz` | — |

## `public.public_api_rate_limits`

Source: [`20261103130000_public_api_rate_limiter.sql`](../../supabase/migrations/20261103130000_public_api_rate_limiter.sql).

| Column | Type | Key |
|---|---|---|
| `client_key` | `text` | PK |
| `window_started_at` | `timestamptz` | — |
| `hits` | `integer` | — |

## `public.appointment_booking_idempotency`

Source: [`20261103140000_patient_booking_idempotency.sql`](../../supabase/migrations/20261103140000_patient_booking_idempotency.sql).

| Column | Type | Key |
|---|---|---|
| `key_hash` | `text` | PK |
| `payload_hash` | `text` | — |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `response` | `jsonb` | — |
| `created_at` | `timestamptz` | — |

## `public.clinic_settings_audit`

Source: [`20261104120000_admin_clinic_settings_api.sql`](../../supabase/migrations/20261104120000_admin_clinic_settings_api.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `action` | `text` | — |
| `actor_user_id` | `uuid` | — |
| `changes` | `jsonb` | — |
| `created_at` | `timestamptz` | — |

## `public.clinic_admin_audit`

Source: [`20261104150000_admin_doctor_service_schedule_api.sql`](../../supabase/migrations/20261104150000_admin_doctor_service_schedule_api.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `action` | `text` | — |
| `entity_type` | `text` | — |
| `entity_id` | `text` | — |
| `actor_user_id` | `uuid` | — |
| `changes` | `jsonb` | — |
| `created_at` | `timestamptz` | — |

## `public.appointment_webhook_events`

Source: [`20261106120000_appointment_change_webhook_events.sql`](../../supabase/migrations/20261106120000_appointment_change_webhook_events.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `event_type` | `text` | — |
| `payload` | `jsonb` | — |
| `authorization_hash` | `text` | — |
| `actor_user_id` | `uuid` | — |
| `status` | `text` | — |
| `attempts` | `integer` | — |
| `created_at` | `timestamptz` | — |
| `sent_at` | `timestamptz` | — |
| `self_service_token_envelope` | `text` | — |

## `public.appointment_verifications`

Source: [`20261110130000_appointment_verification_request.sql`](../../supabase/migrations/20261110130000_appointment_verification_request.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `code_hash` | `text` | — |
| `expires_at` | `timestamptz` | — |
| `attempts` | `integer` | — |
| `lockout_until` | `timestamptz` | — |
| `consumed_at` | `timestamptz` | — |
| `created_at` | `timestamptz` | — |

## `public.appointment_sessions`

Source: [`20261110140000_appointment_verification_confirm.sql`](../../supabase/migrations/20261110140000_appointment_verification_confirm.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `token_hash` | `text` | — |
| `expires_at` | `timestamptz` | — |
| `created_at` | `timestamptz` | — |

## `public.feedback_submissions`

Source: [`20261113120000_feedback_submissions.sql`](../../supabase/migrations/20261113120000_feedback_submissions.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `feedback_code` | `text` | — |
| `submission_token_hash` | `text` | — |
| `patient_name` | `text` | — |
| `patient_phone` | `text` | — |
| `patient_email` | `text` | — |
| `language` | `text` | — |
| `overall_rating` | `smallint` | — |
| `consented_at` | `timestamptz` | — |
| `processing_status` | `text` | — |
| `created_at` | `timestamptz` | — |
| `service_slug` | `text` | FK → `services.slug` |
| `doctor_slug` | `text` | FK → `doctors.slug` |
| `visit_date` | `date` | — |
| `answers` | `jsonb` | — |
| `contact_requested` | `boolean` | — |
| `free_text` | `text` | — |

## `public.feedback_analysis`

Source: [`20261114130000_feedback_analysis_callback.sql`](../../supabase/migrations/20261114130000_feedback_analysis_callback.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `feedback_submission_id` | `uuid` | FK → `feedback_submissions.id` |
| `feedback_code` | `text` | FK → `feedback_submissions.feedback_code` |
| `sentiment_score` | `numeric(6,5)` | — |
| `satisfaction_label` | `text` | — |
| `issue_categories` | `text[]` | — |
| `issue_summary` | `text` | — |
| `severity` | `text` | — |
| `analyzed_at` | `timestamptz` | — |

## `public.patient_profile_audit`

Source: [`20261115140000_staff_copilot_patient_drafts.sql`](../../supabase/migrations/20261115140000_staff_copilot_patient_drafts.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `bigint` | PK |
| `patient_record_id` | `uuid` | FK → `patient_records.id` |
| `patient_code` | `text` | — |
| `actor_user_id` | `uuid` | — |
| `action` | `text` | — |
| `changed_fields` | `text[]` | — |
| `created_at` | `timestamptz` | — |

## `public.staff_copilot_appointment_idempotency`

Source: [`20261115170000_staff_copilot_appointment_drafts.sql`](../../supabase/migrations/20261115170000_staff_copilot_appointment_drafts.sql).

| Column | Type | Key |
|---|---|---|
| `key_hash` | `text` | PK |
| `payload_hash` | `text` | — |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `response` | `jsonb` | — |
| `created_at` | `timestamptz` | — |

## `public.admin_schedule_exception_previews`

Source: [`20261121120000_schedule_exception_impact_confirmation.sql`](../../supabase/migrations/20261121120000_schedule_exception_impact_confirmation.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `actor_user_id` | `uuid` | — |
| `doctor_slug` | `text` | FK → `doctors.slug` |
| `exception_date` | `date` | — |
| `patch` | `jsonb` | — |
| `snapshot` | `jsonb` | — |
| `created_at` | `timestamptz` | — |
| `expires_at` | `timestamptz` | — |
| `consumed_at` | `timestamptz` | — |

## `public.appointment_deposit_reviews`

Source: [`20261122210000_deposit_review_and_income.sql`](../../supabase/migrations/20261122210000_deposit_review_and_income.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `booking_reference` | `text` | — |
| `decision` | `text` | — |
| `channel` | `text` | — |
| `actor_identity` | `text` | — |
| `outcome` | `text` | — |
| `deposit_amount_egp` | `numeric(12,2)` | — |
| `reviewed_at` | `timestamptz` | — |
| `deposit_payment_cycle_id` | `uuid` | — |

## `public.appointment_quote_snapshots`

Source: [`20261123090000_carry_deposit_appointments_through_disruptions.sql`](../../supabase/migrations/20261123090000_carry_deposit_appointments_through_disruptions.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `version` | `integer` | — |
| `source` | `text` | — |
| `disruption_cycle_id` | `uuid` | — |
| `doctor_slug` | `text` | — |
| `total_price_egp` | `numeric(12,2)` | — |
| `total_deposit_egp` | `numeric(12,2)` | — |
| `services` | `jsonb` | — |
| `accepted_at` | `timestamptz` | — |

## `public.appointment_deposit_reconciliations`

Source: [`20261123090000_carry_deposit_appointments_through_disruptions.sql`](../../supabase/migrations/20261123090000_carry_deposit_appointments_through_disruptions.sql).

| Column | Type | Key |
|---|---|---|
| `id` | `uuid` | PK |
| `appointment_id` | `uuid` | FK → `appointments.id` |
| `disruption_cycle_id` | `uuid` | — |
| `old_payment_cycle_id` | `uuid` | — |
| `new_payment_cycle_id` | `uuid` | — |
| `old_doctor_slug` | `text` | — |
| `new_doctor_slug` | `text` | — |
| `old_total_price_egp` | `numeric(12,2)` | — |
| `new_total_price_egp` | `numeric(12,2)` | — |
| `new_total_deposit_egp` | `numeric(12,2)` | — |
| `collected_before_egp` | `numeric(12,2)` | — |
| `applied_credit_egp` | `numeric(12,2)` | — |
| `unapplied_credit_egp` | `numeric(12,2)` | — |
| `additional_due_egp` | `numeric(12,2)` | — |
| `state` | `text` | — |
| `created_at` | `timestamptz` | — |

## Foreign-key map

| Child field | Referenced field |
|---|---|
| `public.admin_schedule_exception_previews.doctor_slug` | `public.doctors.slug` |
| `public.appointment_access_tokens.appointment_id` | `public.appointments.id` |
| `public.appointment_booking_idempotency.appointment_id` | `public.appointments.id` |
| `public.appointment_deposit_reconciliations.appointment_id` | `public.appointments.id` |
| `public.appointment_deposit_reviews.appointment_id` | `public.appointments.id` |
| `public.appointment_notifications.appointment_id` | `public.appointments.id` |
| `public.appointment_quote_snapshots.appointment_id` | `public.appointments.id` |
| `public.appointment_services.appointment_id` | `public.appointments.id` |
| `public.appointment_services.service` | `public.services.slug` |
| `public.appointment_sessions.appointment_id` | `public.appointments.id` |
| `public.appointment_verifications.appointment_id` | `public.appointments.id` |
| `public.appointment_webhook_events.appointment_id` | `public.appointments.id` |
| `public.appointments.patient_record_id` | `public.patient_records.id` |
| `public.clinic_finance_entries.appointment_id` | `public.appointments.id` |
| `public.doctor_services.doctor_slug` | `public.doctors.slug` |
| `public.doctor_services.service_slug` | `public.services.slug` |
| `public.doctor_weekly_hours.doctor_slug` | `public.doctors.slug` |
| `public.feedback_analysis.feedback_code` | `public.feedback_submissions.feedback_code` |
| `public.feedback_analysis.feedback_submission_id` | `public.feedback_submissions.id` |
| `public.feedback_submissions.doctor_slug` | `public.doctors.slug` |
| `public.feedback_submissions.service_slug` | `public.services.slug` |
| `public.patient_admin_notes.patient_record_id` | `public.patient_records.id` |
| `public.patient_candidate_reviews.candidate_patient_record_id` | `public.patient_records.id` |
| `public.patient_candidate_reviews.patient_record_id` | `public.patient_records.id` |
| `public.patient_contact_logs.patient_record_id` | `public.patient_records.id` |
| `public.patient_profile_audit.patient_record_id` | `public.patient_records.id` |
| `public.schedule_exceptions.doctor_slug` | `public.doctors.slug` |
| `public.staff_copilot_appointment_idempotency.appointment_id` | `public.appointments.id` |
| `public.waitlist_requests.doctor_slug` | `public.doctors.slug` |
| `public.waitlist_requests.patient_record_id` | `public.patient_records.id` |

## Normalization and integrity

- Doctors and services are independent catalog entities; `doctor_services` is their many-to-many eligibility relation and can carry doctor-specific price overrides.
- Appointments store booking-wide state, while `appointment_services` stores the selected service items. Patient details can be linked to a reusable `patient_records` row; nullable links preserve legacy/unlinked appointments.
- Candidate patient matches are kept in a separate review table to avoid automatic identity merges.
- Notification, verification, deposit review, finance, feedback analysis, and audit records are separated from master entities to preserve lifecycle and audit history.
- Price, schedule, and payment-instruction snapshots on a booking intentionally preserve the terms accepted at that time. These are historical snapshots; the current catalog remains the source for new quotes.
- The relational model uses primary/foreign keys, checks, indexes, exclusion/idempotency rules, triggers, RPCs, grants, and RLS as defined across migrations.

## Final physical-schema check

Apply every migration to the intended Supabase project, export/introspect the resulting schema, and compare columns, keys, indexes, constraints, triggers, grants, and RLS. Record the verified environment and migration version. Do not include credentials or patient rows.
