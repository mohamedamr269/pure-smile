# Booking Activity Diagram

```mermaid
flowchart TD
  Start([Start]) --> Browse[Browse doctors and services]
  Browse --> Select[Select doctor, services, and preferred time]
  Select --> Quote[Request current availability and price]
  Quote --> Available{Slot available and price configured?}
  Available -- No --> Change[Show reason and let patient choose again]
  Change --> Select
  Available -- Yes --> Review[Show quote and deposit terms]
  Review --> Accept{Patient confirms?}
  Accept -- No --> EndCancel([Stop without booking])
  Accept -- Yes --> Submit[Submit booking request]
  Submit --> Recheck[Server atomically rechecks slot and price]
  Recheck --> Valid{Still valid?}
  Valid -- No --> Refresh[Return updated availability or quote]
  Refresh --> Select
  Valid -- Yes --> Deposit{Deposit required?}
  Deposit -- Yes --> Pending[Create pending appointment and payment deadline]
  Pending --> Notify[Send payment instructions / notification]
  Deposit -- No --> Confirmed[Create confirmed appointment]
  Confirmed --> Notify
  Notify --> Done([Show booking result])
```

The database/API performs the authoritative recheck and reservation. The UI's earlier availability result is advisory because another booking can take the slot before submission.
