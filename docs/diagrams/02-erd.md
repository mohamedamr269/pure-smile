# Logical ERD

This is a logical subset of the PostgreSQL schema, centered on appointments, patients, schedules, and deposit review. It omits many audit, notification, feedback, verification, configuration, and idempotency tables. Confirm the deployed schema against migrations before using it as a physical ERD.

See the [migration-derived full table and column inventory](../database/SCHEMA.md).

```mermaid
erDiagram
  AUTH_USER ||--o| STAFF_MEMBER : has_role
  PATIENT_RECORD o|--o{ APPOINTMENT : linked_to
  DOCTOR ||--o{ DOCTOR_SERVICE : eligible_for
  SERVICE ||--o{ DOCTOR_SERVICE : offered_as
  DOCTOR ||--o{ DOCTOR_WEEKLY_HOUR : scheduled_by
  DOCTOR ||--o{ SCHEDULE_EXCEPTION : has_exception
  DOCTOR ||--o{ APPOINTMENT : assigned_to
  APPOINTMENT ||--|{ APPOINTMENT_SERVICE : contains
  SERVICE ||--o{ APPOINTMENT_SERVICE : snapshots
  APPOINTMENT ||--o{ APPOINTMENT_ACCESS_TOKEN : protected_by
  APPOINTMENT ||--o{ APPOINTMENT_DEPOSIT_REVIEW : reviewed_by
  APPOINTMENT ||--o{ APPOINTMENT_QUOTE_SNAPSHOT : repriced_as
  APPOINTMENT ||--o{ APPOINTMENT_DEPOSIT_RECONCILIATION : reconciled_by
  PATIENT_RECORD ||--o{ WAITLIST_REQUEST : requests
  DOCTOR ||--o{ WAITLIST_REQUEST : requested_for

  AUTH_USER {
    uuid id PK
  }
  STAFF_MEMBER {
    uuid user_id PK, FK
    text role
  }
  PATIENT_RECORD {
    uuid id PK
    text full_name
    text phone
    text email
  }
  DOCTOR {
    text slug PK
    text name_ar
    text name_en
    boolean is_active
  }
  SERVICE {
    text slug PK
    text name_ar
    text name_en
    numeric price_egp
    boolean is_active
  }
  DOCTOR_SERVICE {
    text doctor_slug PK, FK
    text service_slug PK, FK
    numeric price_egp
  }
  DOCTOR_WEEKLY_HOUR {
    uuid id PK
    text doctor_slug FK
    int weekday
  }
  SCHEDULE_EXCEPTION {
    uuid id PK
    text doctor_slug FK
    date exception_date
  }
  APPOINTMENT {
    uuid id PK
    uuid patient_record_id FK
    text doctor
    text status
    timestamptz starts_at
    timestamptz ends_at
    numeric total_price_egp
    text deposit_payment_state
  }
  APPOINTMENT_SERVICE {
    uuid appointment_id PK, FK
    text service PK, FK
    numeric price_egp
    numeric deposit_amount_egp
  }
  APPOINTMENT_ACCESS_TOKEN {
    uuid id PK
    uuid appointment_id FK
    text token_hash
  }
  APPOINTMENT_DEPOSIT_REVIEW {
    uuid id PK
    uuid appointment_id FK
    text decision
    text channel
    timestamptz reviewed_at
  }
  APPOINTMENT_QUOTE_SNAPSHOT {
    uuid id PK
    uuid appointment_id FK
    numeric total_price_egp
  }
  APPOINTMENT_DEPOSIT_RECONCILIATION {
    uuid id PK
    uuid appointment_id FK
    text status
  }
  WAITLIST_REQUEST {
    uuid id PK
    uuid patient_record_id FK
    text doctor_slug FK
    text status
  }
```

The schema intentionally shows domain-level columns and key relationships only; omitted columns and table constraints remain defined by the migrations. `appointment_services` has a composite primary key (`appointment_id`, `service`). `appointments.doctor` is a stored doctor value in the current model and is not shown as a foreign key; the Doctor-to-Appointment line is a logical association by the stored doctor slug. Verify that association against the live schema before treating it as a physical FK.
