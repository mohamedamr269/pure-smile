# Use Case Diagram

Scope: patient booking and self-service, clinic operations, administration, payment review, and AI-assisted support.

```mermaid
flowchart LR
  Patient[Patient]
  Reception[Receptionist]
  Admin[Clinic administrator]
  Reviewer[Authorized payment reviewer]
  Provider[Messaging / voice provider]
  Milo[Milo assistant]
  System((Pure Smile platform))

  Patient --> UC1([Browse clinic, doctors, services])
  Patient --> UC2([Check availability and quote])
  Patient --> UC3([Book appointment])
  Patient --> UC4([Verify identity and manage booking])
  Patient --> UC5([Send feedback or ask a question])
  Reception --> UC6([Search appointments and patient records])
  Reception --> UC7([Manage roster and waitlist])
  Reception --> UC8([Review feedback and contact history])
  Admin --> UC9([Manage clinic catalog, prices and schedules])
  Admin --> UC10([Review analytics and finance])
  Reviewer --> UC11([Approve or reject deposit review])
  Provider --> UC12([Deliver message or voice session])
  Milo --> UC13([Answer supported clinic questions])
  Milo --> UC14([Request supported booking actions])

  UC1 -.-> System
  UC2 -.-> System
  UC3 -.-> System
  UC4 -.-> System
  UC5 -.-> System
  UC6 -.-> System
  UC7 -.-> System
  UC8 -.-> System
  UC9 -.-> System
  UC10 -.-> System
  UC11 -.-> System
  UC12 -.-> System
  UC13 -.-> System
  UC14 -.-> System
```

AI-assisted actions remain constrained by server APIs and human review rules; this diagram does not grant Milo independent authority to confirm payment or perform unsupported clinical diagnosis.
