# Deployment Diagram

```mermaid
flowchart LR
  Browser[Patient / staff browser]
  subgraph VercelCloud[Vercel-hosted web and API]
    Static[React static assets]
    APIRoutes[Server API routes]
  end
  subgraph SupabaseCloud[Supabase project]
    Auth[Supabase Auth]
    Edge[Edge Functions]
    DB[(Managed PostgreSQL)]
  end
  subgraph AutomationHost[Separately configured automation environment]
    N8N[n8n runtime]
    Redis[(Redis instance, if configured)]
  end
  WhatsApp[WhatsApp / Evolution provider]
  Voice[ElevenLabs]
  Email[Email provider]
  AI[AI model APIs]

  Browser --> Static
  Browser --> APIRoutes
  APIRoutes --> Edge
  Edge --> DB
  APIRoutes --> Auth
  Edge --> N8N
  N8N <--> Redis
  N8N <--> WhatsApp
  N8N --> AI
  Edge <--> Voice
  Edge --> Email
```

This is a logical deployment target inferred from repository configuration and documentation. It is not a deployment record: hostnames, regions, private networking, environment separation, scaling, backups, and rollback settings must be filled from the actual provider dashboards and release process. Never add credentials or private endpoints to this diagram.
