# Domain Class Diagram

R5 lists a Class Diagram explicitly under System Analysis & Design. This conceptual domain model satisfies that documentation item without pretending that PostgreSQL rows are application classes. Attributes are representative; methods belong to application services and API/RPC layers.

```mermaid
classDiagram
  class PatientRecord {
    +UUID id
    +String fullName
    +String phone
    +String email
  }
  class Appointment {
    +UUID id
    +String status
    +Instant startsAt
    +Instant endsAt
    +Money totalPriceSnapshot
    +DepositState depositState
  }
  class AppointmentService {
    +String serviceSlug
    +Money priceSnapshot
    +Decimal depositSnapshot
  }
  class Doctor {
    +String slug
    +String name
    +Boolean active
  }
  class Service {
    +String slug
    +String name
    +Money basePrice
  }
  class StaffMember {
    +UUID userId
    +StaffRole role
  }
  class DepositReview {
    +UUID id
    +Decision decision
    +Instant reviewedAt
  }
  class BookingService {
    +quoteAvailability()
    +createAppointment()
    +cancelAppointment()
    +rescheduleAppointment()
  }
  class DepositReviewService {
    +reviewDeposit()
  }

  PatientRecord "0..1" --> "0..*" Appointment : linked patient
  Doctor "1" --> "0..*" Appointment : assigned doctor
  Appointment "1" *-- "1..*" AppointmentService : item snapshots
  Service "1" --> "0..*" AppointmentService : catalog source
  Appointment "1" --> "0..*" DepositReview : review history
  StaffMember "1" --> "0..*" DepositReview : reviewer
  BookingService ..> Appointment : manages
  BookingService ..> Service : quotes
  DepositReviewService ..> DepositReview : records
  DepositReviewService ..> Appointment : updates state
```

The conceptual associations should be cross-checked against current migration constraints before presenting them as physical foreign-key relations. In particular, the doctor association represents the domain assignment; the stored `appointments.doctor` field is not asserted here to be a database FK.
