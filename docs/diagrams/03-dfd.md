# Data Flow Diagrams

## Context level

```mermaid
flowchart LR
  Patient[Patient]
  Staff[Reception / administrator]
  Reviewer[Payment reviewer]
  Providers[Messaging and voice providers]
  AI[AI model providers]
  System((Pure Smile platform))
  Patient -->|booking details, questions, feedback| System
  System -->|availability, booking result, replies| Patient
  Staff -->|authorized clinic operations| System
  System -->|rosters, records, reports| Staff
  Reviewer -->|deposit decision| System
  System -->|review request and outcome| Reviewer
  Providers -->|inbound messages / voice turns| System
  System -->|outbound notifications / voice session| Providers
  System -->|approved prompt context| AI
  AI -->|generated response| System
```

## Level 1: booking and communication

```mermaid
flowchart LR
  P[Patient]
  S[Staff]
  Pay[Payment reviewer]
  Web[1. Web application]
  API[2. Vercel API gateway]
  Edge[3. Supabase Edge Functions]
  DB[(D1. PostgreSQL / RLS / RPC)]
  Auto[4. n8n automation]
  Redis[(D2. Redis state / deduplication)]
  Channel[5. WhatsApp / voice provider]
  Model[6. AI model]

  P -->|criteria, booking request| Web
  Web -->|validated request| API
  API -->|server-side operation| Edge
  Edge -->|read/write booking, catalog, patient| DB
  DB -->|availability / authoritative result| Edge
  Edge -->|result| API
  API -->|display result| Web
  Web --> P
  S -->|staff action| API
  API -->|role-checked operation| Edge
  Pay -->|decision| Auto
  Edge -->|event / notification job| Auto
  Auto <-->|short-lived workflow state| Redis
  Auto <-->|inbound/outbound messages| Channel
  Auto -->|sanitized context| Model
  Model -->|draft response| Auto
  Auto -->|decision request / status| Edge
  Edge -->|persist authoritative outcome| DB
```

Data minimization, authorization, and provider retention settings must be verified in each deployed environment; this DFD is a system-level view, not a privacy assessment.
