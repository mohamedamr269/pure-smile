# Demo clinic setup (issue #6) — showcase booking configuration

The site already ships with public catalog rows for a fictional showcase:

- doctor `dr-mariam-ahmed` — "Dr. Mariam Ahmed"
- service `teeth-cleaning` — "Teeth Cleaning", 45 minutes

These are **fictional showcase data**. This workflow makes them bookable for
demos **without** inventing real clinic details. It is separate from the real
clinic rollout in [SETUP.md](SETUP.md).

## 0. Prerequisites

- Supabase CLI linked (the linked project matters only if you opt in below).
- Applied migrations, including `20261028120000_appointment_access_tokens_one_per_appointment.sql`
  (`supabase db push` on a project that is still on the older revision).
- The catalog doctor/service rows exist (they come from the catalog migration).

## 1. What it configures (and refuses to touch)

Configures the **existing** rows only:

| Object | Change |
| --- | --- |
| `services.teeth-cleaning` | `buffer_minutes = 10`; duration must already be 45 min (never altered) |
| `doctor_services` | `dr-mariam-ahmed` offers `teeth-cleaning` |
| `doctor_weekly_hours` | weekdays `[0,1,2,3,4,6]` (Sat–Thu, Friday omitted — DB weekday 0=Sunday) 10:00–22:00 Africa/Cairo |
| demo staff account (optional step) | one Supabase Auth user + a `staff_members` roster row |

Refuses to touch or create: appointments, patients, contact messages,
schedule exceptions, and any new doctor/service catalog rows.
Idempotent — re-running setup is safe. The first setup saves the prior buffer
and which rows the setup actually inserted (using returned row IDs for weekly
hours) in a local state file under
`%LOCALAPPDATA%/clinic-connect-demo-state/` (or
`~/.local/share/clinic-connect-demo-state/` when `LOCALAPPDATA` is unset). The
file contains no credentials. Keep it on the same computer until rollback;
rollback refuses to run without it. Setup also refuses a missing or changed
duration instead of guessing or altering it.

## 2. Run it (default: local Supabase only)

```bash
# target = local stack only, unless you opt in:
SUPABASE_URL=http://127.0.0.1:54321

npm run demo:clinic           # = node supabase/demo/setup-demo-clinic.mjs plan
node supabase/demo/setup-demo-clinic.mjs setup     # apply
node supabase/demo/setup-demo-clinic.mjs rollback  # undo schedule/service changes
```

Credentials come from environment variables only (never hard-coded, never
printed):

```bash
SUPABASE_SERVICE_KEY=<service key of the target>   # not committed, not echoed
DEMO_STAFF_EMAIL=<mailbox for the showcase account>
DEMO_STAFF_PASSWORD=<password you choose>
```

Account step behavior (uses the supported Supabase Auth **admin API**):

- Creates a user via `auth.admin.createUser` with `email_confirm: true` and a
  `demo_showcase` app-metadata marker, which lets removal verify ownership.
- If an auth user already exists for that e-mail: **refused by default**, and
  no password is ever reset or re-created. After consciously reviewing the
  account, re-run with `DEMO_ALLOW_EXISTING_ACCOUNT=1` to register that
  existing user (unchanged) in the roster.
- Skip the account step entirely with `DEMO_SKIP_STAFF_ACCOUNT=1`, or by not
  setting `DEMO_STAFF_EMAIL`.
- Preview without any network: `... plan`.

## 3. Remote execution is opt-in and ref-guarded

By default the tool **refuses** any hosted URL. To run against the linked
cloud project, all of the following must be true:

1. Explicit opt-in: pass `DEMO_ALLOW_REMOTE=1` (or `--remote`).
2. The URL's project ref exactly matches the expected demo project
   (`ctjexgtwgmubkhxvjuow`); otherwise the guard aborts. This expected ref is
   a reviewed constant in the script — changing it is a deliberate edit.

```bash
DEMO_ALLOW_REMOTE=1 SUPABASE_URL=https://ctjexgtwgmubkhxvjuow.supabase.co \
SUPABASE_SERVICE_KEY=... DEMO_STAFF_EMAIL=... DEMO_STAFF_PASSWORD=... \
node supabase/demo/setup-demo-clinic.mjs setup
```

Never run this tool with a service key other than the target project's.

## 4. Rollback

```bash
node supabase/demo/setup-demo-clinic.mjs rollback
```

Deletes only exact eligibility/hour rows that were absent in the saved
pre-setup snapshot, and restores the service's prior buffer value. Existing
matching rows are preserved. A missing/corrupt snapshot blocks rollback so it
cannot guess which rows to delete. Successful rollback removes the state file.

The showcase appointments/patients tables are never wiped by this tool.

## 5. Removing the demo staff account

Two explicit confirmations are required:

1. The normal connection-target guard (local only, or `DEMO_ALLOW_REMOTE=1`
   on the expected ref).
2. `DEMO_REMOVE_ACCOUNT=1` (destructive step).

```bash
DEMO_REMOVE_ACCOUNT=1 \
node supabase/demo/setup-demo-clinic.mjs remove-staff-account
```

Or by hand in the Supabase dashboard: delete the `staff_members` row first
(SQL editor: `delete from public.staff_members where user_id = '<auth-user-id>';`),
then delete the auth user in Authentication → Users. Without its
`staff_members` row the account already signs in with **no** access. The CLI
deletes only users it created with the `demo_showcase` marker; if an existing
account was reused, it refuses to delete that account.

## 6. Real clinic setup instead?

Use [SETUP.md](SETUP.md), not this file. Key differences:

| | Demo setup (this doc) | Real clinic rollout (SETUP.md) |
| --- | --- | --- |
| Data | fictional showcase values | the clinic's real doctors, services, hours |
| Who enters schedules | this batched script | staff, interactively via the `/staff` panel |
| Accounts | one showcase account, env-supplied | one real employee account per person |
| Buffers/durations | showcase 45/10 | explicitly configured per real service |
| Database | safe to reset/rollback at will | production records; never bulk-deleted |
