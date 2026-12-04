# Sequence Diagrams

## Patient booking with a deposit

```mermaid
sequenceDiagram
  actor P as Patient
  participant W as Web app
  participant V as Vercel API
  participant E as Supabase Edge/API
  participant D as PostgreSQL
  participant N as n8n
  participant C as Messaging provider
  P->>W: Select doctor, services, slot
  W->>V: Request quote and availability
  V->>E: Validate request
  E->>D: Read catalog and slot state
  D-->>E: Current quote and availability
  E-->>W: Quote and available slots
  P->>W: Confirm booking
  W->>V: Submit booking with accepted quote
  V->>E: Create appointment
  E->>D: Atomically revalidate and reserve slot
  D-->>E: Appointment + deposit state
  E-->>V: Booking result and instructions
  V-->>W: Show result
  E-->>N: Queue notification event
  N->>C: Send patient notification
  C-->>N: Provider delivery response
```

## Deposit decision

```mermaid
sequenceDiagram
  actor R as Authorized reviewer
  participant N as n8n listener
  participant V as Vercel API
  participant D as PostgreSQL
  R->>N: Approve or reject pending review
  N->>N: Parse and validate reference/decision
  N->>V: Submit decision through restricted API
  V->>D: Check role, current review state, replay guard
  D->>D: Record review and update booking atomically
  D-->>V: Accepted result or safe rejection
  V-->>N: Decision outcome
  N-->>R: Report outcome
```

The sequence shows the intended documented boundaries. Confirm exact deployed endpoints, authentication, and provider receipt semantics before using it as operational evidence.
