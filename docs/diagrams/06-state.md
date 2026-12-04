# State Diagrams

## Appointment lifecycle (simplified)

```mermaid
stateDiagram-v2
  [*] --> Pending: deposit required or staff hold
  [*] --> Confirmed: booking needs no deposit
  Pending --> Confirmed: authorized deposit approval
  Pending --> Cancelled: reject / patient cancel / expiry
  Pending --> Pending: reminder or review still pending
  Confirmed --> RescheduleRequired: schedule disruption
  Confirmed --> Completed: visit completed
  Confirmed --> Cancelled: authorized cancellation
  RescheduleRequired --> Confirmed: new time accepted
  RescheduleRequired --> Cancelled: cancellation path
  Completed --> [*]
  Cancelled --> [*]
```

## Deposit payment lifecycle

```mermaid
stateDiagram-v2
  [*] --> NotRequired
  [*] --> AwaitingPayment: deposit configured
  AwaitingPayment --> Approved: reviewer approves
  AwaitingPayment --> Rejected: reviewer rejects
  AwaitingPayment --> Expired: deadline passes
  AwaitingPayment --> Cancelled: patient/staff cancellation
  AwaitingPayment --> PausedForDisruption: schedule impact
  PausedForDisruption --> AwaitingPayment: reconciled and resumed
  PausedForDisruption --> Cancelled: cancel and reconcile
  Approved --> [*]
  Rejected --> [*]
  Expired --> [*]
  Cancelled --> [*]
  NotRequired --> [*]
```

These are simplified views of separate appointment and deposit state fields. They do not enumerate every guarded transition or every internal result; consult migrations and RPCs for transition rules.
