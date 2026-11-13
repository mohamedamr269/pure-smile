# n8n draft edits — present times as 12-hour clock times (patients' natural reading)

Decision (2026-11-13, updated by issue #166): patients do not speak in
24-hour times. Every patient-facing surface presents Cairo-local 12-hour
clock times — "1:00 م" in Arabic, "1:00 PM" in English — and since issue
#166 the API itself does too: each `check_availability` slot's `label` is
already the 12-hour `h:mm AM/PM` value (an explicit AM/PM marker, e.g.
"3:30 PM"), while the paired UTC `start` stays the exact instant to pass
unchanged to `create_booking` / `reschedule_booking`. The website side is
implemented (`formatSlotLabel` / `formatInstantLabel` in
`src/lib/onlineBooking.ts`, pinned by `tests/unit/slot-label-format.test.mjs`).

The three UNPUBLISHED drafts below still describe the 24-hour presentation.
Apply these edits in the n8n editor, then publish:

## 1. `My workflow 2` (Milo agent prompt)

Add to the time-handling rules (next to the existing local-vs-UTC rule):

> Present every appointment time to the patient as a Cairo-local 12-hour
> clock time, exactly as people say it: in Arabic use "1:30 م" / "9:00 ص";
> in English use "1:30 PM" / "9:00 AM". Never say a raw 24-hour time
> ("13:30"), a bare number ("13", "14", "14.5"), or a decimal hour.
> The availability `label` already reads this way; present it (or its
> Arabic marker form) directly and keep using the paired UTC `start`
> unchanged — 12-hour wording must never be sent back to any tool or
> booking call.

Keep the existing rule that a booking action must use a fresh
`check_availability` result: the 12-hour wording changes nothing about
which `start` value is sent.

## 2. `Pure Smile Tools MCP` (tool descriptions)

- `check_availability`: replace the old "returns `label` (Cairo-local
  `HH:MM`, 24-hour)" wording with: "returns `label` (Cairo-local 12-hour
  display value, `h:mm AM/PM` — e.g. `3:30 PM`) and the paired UTC
  `start`. Present `label` to the patient as-is in English (or swap the
  AM/PM marker for "م"/"ص" in Arabic); pass `start` unchanged to booking
  and reschedule — `label` is display only."
- `create_booking` / `reschedule_booking`: add "The `start` argument is
  always the exact UTC value returned by `check_availability` — never a
  12-hour or 24-hour local string."
- `lookup_booking` / verification tools: add "Present `local_time` as a
  12-hour clock time; do not show the raw 24-hour string."

## 3. `Booking Confirmation Message - WhatsApp`

The reminder template's visit-time body parameter should read naturally:
keep/build it with `Intl.DateTimeFormat('ar-EG', { timeZone:
'Africa/Cairo', dateStyle: 'full', timeStyle: 'short' })` — `ar-EG`
`timeStyle: 'short'` already yields 12-hour ("١٠:٠٠ م"). The
repository copy `supabase/n8n/appointment-whatsapp-delivery.workflow.json`
already does this; if the n8n draft was changed to force `HH:MM`
(24-hour) in the earlier unification pass, revert that formatting to the
expression above.

## Verification

After publishing, re-run acceptance cases A01, B03, E01 from
`docs/testing/milo-agent-acceptance-plan.md` — they now expect 12-hour
presentation.
