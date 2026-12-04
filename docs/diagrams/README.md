# Pure Smile system diagrams

These diagrams are separate, GitHub-renderable Mermaid documents. They describe the repository implementation and its documented integrations; they do not prove a hosted service is deployed or active. The ERD is a logical subset of the database, not a full generated schema. Review these drafts with the team/supervisor before treating them as an approved baseline.

## Diagrams

1. [Use Case](01-use-case.md)
2. [ERD and schema scope](02-erd.md)
3. [DFD context and level 1](03-dfd.md)
4. [Sequence diagrams](04-sequence.md)
5. [Activity diagram](05-activity.md)
6. [Appointment and deposit state diagrams](06-state.md)
7. [Architecture and components](07-architecture-component.md)
8. [Deployment diagram](08-deployment.md)
9. [Class diagram](09-class.md)

## Sources and assumptions

- Database entities and relations are based on `supabase/migrations/`, especially the appointment, catalog, patient, scheduling, multi-service and deposit migrations.
- API and component boundaries are based on `docs/api/openapi.yaml`, `README.md`, Edge Functions, Vercel API routes, and architecture decisions in `docs/adr/`.
- External provider nodes show integration boundaries only. Credentials, production configuration, and runtime state are intentionally not represented.
- Mermaid diagrams are source documents; GitHub renders the diagrams when each Markdown file is opened.
