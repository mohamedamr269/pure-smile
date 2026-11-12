# Reusable Patient Records for Receptionist Workflows

**Status: accepted**

Staff (receptionists and clinic administrators) require reusable patient records to look up booking contact details, review appointment history across visits, and link new appointments without re-entering patient details or fragmenting patient history.

## Scope Boundary

Patient records store booking contact details and optional demographics:
- Full name
- Phone number
- Email address (optional)
- Date of birth (optional; age is derived for display)
- Gender (optional)

Staff may keep a separate, append-only administrative note and contact log for scheduling operations. Each entry records its staff author and timestamp. These are not clinical records.

Clinical history, diagnoses, treatment plans, clinical observations, and medical history are strictly excluded from this scheduling system. Only authorized clinic staff can read patient profiles, administrative notes, contact logs, and linked appointment history; patients cannot access CRM records.

## Decisions

1. **Staff-only Row Level Security**: Patient records (`patient_records`) and candidate match reviews (`patient_candidate_reviews`) are protected by Supabase RLS. The `is_staff()` policy gates all reads and writes. Anonymous users and non-staff authenticated users have no read, insert, update, or delete privileges.
2. **Appointment Linkage & Legacy Preservation**: `appointments` references `patient_records` via `patient_record_id`. Existing legacy appointments remain unmerged (`patient_record_id` is null) and are never automatically merged. Staff can inspect unmerged appointments and explicitly confirm a clear match to link them to a patient record.
3. **Phone First Clue & Ambiguity Handling**: Staff search by name or phone, with phone serving as the primary clue. When multiple records match a query, staff must explicitly choose the intended record; ambiguous matches are never automatically merged.
4. **Public Online Booking Resolution**: When a patient books an appointment online:
   - If the phone does not match any existing patient record, a new record is created and linked to the appointment.
   - If the phone unambiguously matches exactly one existing patient record with the same name, the appointment is linked to that record.
   - If the phone matches existing records under a different name, or matches multiple records, the booking creates a separate patient record, links the new appointment to it, and surfaces a pending candidate review (`patient_candidate_reviews`) for later receptionist review.
5. **Staff Review & Disambiguation**: Receptionists can review candidate matches in the staff panel. Staff can explicitly confirm a match (merging records and reassigning appointments) or dismiss the candidate review (retaining separate records for distinct individuals sharing a phone number).
6. **Staff Profile Creation Contact Guard**: Direct staff-created profiles are rejected when the normalized phone number or case-insensitive email already exists, including when legacy data has several records for that contact. The matching records are returned for explicit selection; the system never silently merges them. This guard applies to the staff profile-creation flow and does not change the public booking duplicate-review behavior in decision 4.
