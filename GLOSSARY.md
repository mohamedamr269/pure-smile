# Appointment Booking

This context manages patient appointments at the clinic, from choosing a service and doctor to confirming or changing a visit.

## Scheduling

**Appointment**:
A visit for a patient with a selected service, doctor, and date and time.

**Confirmed appointment**:
An appointment whose time has been reserved after availability was checked. Staff approval is not part of confirmation.

**Doctor availability**:
The times when a doctor can see patients, based on their recurring working hours and date-specific exceptions.

**Schedule exception**:
A date-specific change to a doctor's regular availability, such as leave, a closure, or adjusted hours.

**Service duration**:
The amount of time reserved for a service during an appointment. A service without a defined duration cannot be booked online.

**Appointment buffer**:
The configurable time reserved after a service before the doctor can accept another appointment.

**Patient**:
A person receiving care from the clinic with a reusable record containing their name and contact details and linking their appointments over time. The first release shows appointment history and excludes clinical history and staff notes.

**Receptionist**:
The showcase employee role that searches patient records and creates, edits, or cancels appointments.

**Clinic administrator**:
The showcase employee role that manages doctor records, schedules, clinic documents, and management dashboards.

**Patient matching**:
The process of deciding whether incoming appointment details belong to an existing patient record. Phone number is the primary matching clue; staff resolve ambiguous matches before linking the appointment.
