# Appointment Booking

This context manages patient appointments at the clinic, from choosing a service and doctor to confirming or changing a visit.

## Scheduling

**Appointment**:
A visit for a patient with a selected service, doctor, and date and time.

**Confirmed appointment**:
An appointment whose time has been reserved after availability was checked. Staff approval is not part of confirmation.

**Booking ID**:
A readable identifier displayed for a booking. Patients may share it with clinic staff for lookup in the authenticated panel; it does not grant public access. Patient self-service uses the secure token link delivered by e-mail.

**Doctor availability**:
The times when a doctor can see patients, based on their recurring working hours and date-specific exceptions.

**Schedule exception**:
A date-specific change to a doctor's regular availability, such as leave, a closure, or adjusted hours.

**Service duration**:
The amount of time reserved for a service during an appointment. A service without a defined duration cannot be booked online.

**Appointment buffer**:
The configurable time reserved after a service before the doctor can accept another appointment.

**Base price**:
The administrator-configured EGP price of a service (`services.price_egp`). NULL means the price is UNSET — the service is not bookable self-service until pricing is configured; it is never confused with `0`, which is a real (free) price.

**Price override**:
An optional per-doctor EGP price on a doctor/service eligibility pair (`doctor_services.price_egp`). NULL inherits the service base price.

**Effective price**:
The EGP amount a patient pays for one doctor/service pair: the override when set, otherwise the base price. Always computed server-side (a public `booking_price_quote` RPC), never by the browser.

**Price snapshot**:
The immutable per-service and total EGP amounts stored on a confirmed appointment at booking time. Later catalog or override edits never rewrite committed snapshots; a staff-changed service selection re-prices, time/doctor-only changes preserve them.

**Catalog pricing lock**:
The row lock protocol that makes quote revalidation atomic against admin price edits (`lock_catalog_pricing_rows`, issue #85). Every transaction touching effective prices takes `FOR UPDATE` on the price-bearing rows in one fixed order — doctor rows, then services rows by slug, then doctor_services rows by slug — and admin price writers lock a subset of the same schedule, so a committed edit and a booking can never interleave between a price read and the visit's committed write, and no deadlocks are possible.

**Waitlist request**:
A staff-or-patient request recorded when no suitable appointment time is available. It references a patient record, a requested doctor, one or more eligible services, and preferred dates and times, and never creates an appointment or reserves capacity. Staff move it through waiting, offered, booked, withdrawn, or expired; an **offered time is not a reservation** - contact is manual and the final visit is booked only through the normal atomic appointment path.

**Staff role**:
The server-authoritative capability level recorded on a staff member's roster row: `receptionist` or `administrator`. Decided only by an operator at provisioning; never self-registered or self-assigned.

**Receptionist**:
A staff member whose role covers the shared appointment workflow - the appointment roster, patient search, and appointment status changes - and nothing else.

**Clinic administrator**:
A staff member whose role covers everything a receptionist can do plus clinic administration: weekly hours, schedule exceptions, service durations and buffers, base service prices and per-doctor price overrides, and doctor/service eligibility.

**Patient record**:
A staff-only record containing a patient's booking contact details (full name, phone number, and optional email) and optional demographics (date of birth, gender), accompanied by administrative notes and contact logs (issue #46, ADR-0003). Strictly excludes clinical data, diagnoses, observations, or treatment plans.

**Ambiguous match**:
A situation where a phone number matches existing patient records under a different name or matches multiple records. Ambiguous matches are never auto-merged; they require explicit staff review.

**Unmerged appointment**:
An appointment not yet linked to a patient record (such as legacy appointments). Remains unmerged until authorized staff explicitly reviews and confirms a clear match.

**Appointment notification**:
The server-authoritative record of one message the clinic owes a patient for one appointment - a **reminder**, due two hours before the visit starts, and a **feedback request**, due two hours after the visit's scheduled end. One of each per appointment, ever: duplicates are impossible at the storage layer. Rescheduling re-times a pending message; cancelling or revoking keeps the sent history. A reminder is deliverable only while the visit is still active; a feedback request only after staff mark the visit completed.

**Notification claim**:
The atomic worker step that takes ownership of a due, deliverable message so exactly one delivery program can send it. A failed delivery de-schedules a retry (the attempt count and next retry time live on the row) until attempts are exhausted; a crashed worker's claim expires and the row becomes claimable again.
