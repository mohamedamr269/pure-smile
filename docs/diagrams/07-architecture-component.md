# Architecture and Component Diagram

```mermaid
flowchart TB
  subgraph Client[Client applications]
    PatientUI[Patient website: React / TypeScript]
    StaffUI[Reception and admin workspaces]
  end
  subgraph Web[Web and API boundary]
    Vercel[Vercel hosting and API routes]
  end
  subgraph Backend[Supabase backend]
    Functions[Edge Functions]
    Postgres[(PostgreSQL: RLS, RPCs, migrations)]
    Auth[Supabase Auth]
  end
  subgraph Automation[Automation and AI]
    N8N[n8n workflow templates / runtime]
    MCP[MCP tool interfaces]
    Redis[(Redis: configured workflow state)]
    Models[AI model APIs]
  end
  subgraph Providers[External providers]
    WhatsApp[WhatsApp / Evolution]
    Voice[ElevenLabs voice]
    Email[Email delivery]
  end

  PatientUI --> Vercel
  StaffUI --> Vercel
  Vercel --> Functions
  Functions --> Postgres
  Functions --> Auth
  Functions -->|server events / claimed notifications| N8N
  N8N --> MCP
  MCP --> Functions
  N8N <--> Redis
  N8N --> Models
  N8N <--> WhatsApp
  Functions <--> Voice
  Functions --> Email
```

This shows logical components documented in the repository. The n8n label distinguishes committed reference templates from any separately managed runtime. Provider connections and deployment configuration must be confirmed independently.
