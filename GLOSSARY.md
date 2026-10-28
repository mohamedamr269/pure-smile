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

**Staff role**:
The server-authoritative capability level recorded on a staff member's roster row: `receptionist` or `administrator`. Decided only by an operator at provisioning; never self-registered or self-assigned.

**Receptionist**:
A staff member whose role covers the shared appointment workflow — the appointment roster, patient search, and appointment status changes — and nothing else.

**Clinic administrator**:
A staff member whose role covers everything a receptionist can do plus clinic administration: weekly hours, schedule exceptions, service durations and buffers, and doctor/service eligibility.
