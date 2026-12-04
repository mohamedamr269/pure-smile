# Coding standards and naming conventions

This short guide records the conventions visible in the current repository and the checks available in `package.json`. It does not claim that every convention is enforced automatically.

## Languages and automated checks

- Frontend: TypeScript and React. Run `npm run typecheck` and `npm run lint` before a release review.
- Build: `npm run build` creates the Vite production build; review its output before deployment.
- Tests: `npm run test:unit`, `npm run test:integration`, and `npm run test:api-contract` are separate suites. Report which suites were run and their commit; do not imply that CI ran a suite that it did not run.
- API contract: `npm run api:lint` validates `docs/api/openapi.yaml`. GitHub Actions currently runs the pinned OpenAPI lint and API-contract unit tests; this workflow is not a general deployment pipeline.
- ESLint flat config applies recommended JavaScript/TypeScript rules to `*.ts` and `*.tsx`, includes React Hooks rules, and warns on invalid React Refresh exports. It ignores `dist` and Supabase Edge Functions.
- TypeScript project settings are maintained in `tsconfig.app.json` and `tsconfig.node.json`.

## Naming and organization

- React components and page components: PascalCase exported component names; keep UI in `src/components/` and route pages in `src/pages/`.
- TypeScript variables and functions: `camelCase`; React components and type/interface names: `PascalCase`.
- Database tables, columns, functions, and SQL migrations: lowercase `snake_case`; use timestamped migration names and add schema changes through migrations.
- API paths and documentation files: follow the existing lowercase, descriptive path/file style. Keep the OpenAPI contract and curl examples in sync when an endpoint changes.
- Unit/integration tests use descriptive scenario names and the repository's `*.test.mjs` pattern.
- Use named constants for shared values; avoid duplicating state or business rules across UI and server code.

## Implementation practices

1. Enforce validation, authorization, pricing, availability, and state transitions on the server/database. Frontend visibility is not an authorization boundary.
2. Treat API/database responses as authoritative. Handle explicit error codes and show a truthful result; never report success based only on an HTTP node completing.
3. Keep access tokens, service-role keys, webhook secrets, patient data, and real contact details out of source control, screenshots, logs, and test evidence.
4. Make database changes additive and review RLS, grants, indexes, constraints, and rollback implications in the migration.
5. Keep user-facing text bilingual where the feature supports Arabic and English, and test RTL/LTR layout behavior.
6. Keep functions/components focused and reusable; avoid putting privileged secrets in browser `VITE_*` variables.

## Branches and review

The repository has issue/feature branches and merged pull requests, but this file does not impose a release branching model. Use a focused branch and pull request for changes, describe behavior and migration/API impact, and attach relevant test results. Confirm the team's branch naming and approval policy before calling it an official strategy.
