# Milo verification tool contract

The `POST /api/v1/appointments/verification/request` endpoint is the single
server-side gate for requesting a verification code. It normalizes the
8-character booking reference, then the service-role database function checks
that the booking exists, is confirmed, and is not blocked by its per-booking
limits before it creates a code or dispatches `verification.requested`.
Unknown, non-confirmed, and throttled requests do not send a code. The public
response is intentionally the same for all of them so callers cannot use the
endpoint to enumerate bookings.

Use the following rules in the live n8n tool description/system instructions:

```text
For a patient asking to reschedule or cancel an existing booking:

1. Ask for the 8-character booking reference. References are case-insensitive;
   preserve all letters and digits and pass the complete reference to the tool.
2. Call request_verification_code once with that reference before calling
   confirm_verification_code, lookup_booking, reschedule_booking, or
   cancel_booking. The endpoint itself checks existence, confirmed status,
   and request limits before it can create or dispatch an OTP. Do not invent a
   separate lookup step and do not claim the booking was found.
3. The endpoint response `sent_if_found` is deliberately indistinguishable.
   It does not prove that a code was created or delivered. Say: “I submitted a
   verification request. If the booking is eligible, the code will be sent to
   its registered WhatsApp number. I can't confirm delivery from this
   response.” Never say a code was definitely sent or delivered.
4. If no code arrives, do not automatically call the request tool again.
   Ask permission before a replacement request and respect the cooldown. If
   the reference may be wrong, ask the patient to check the confirmation or
   contact reception; never reveal whether a booking exists or which phone is
   registered.
5. Continue only after the patient supplies the code. Call
   confirm_verification_code once for that code, pass the exact 6 digits, and
   use the returned session token privately only after success.
```

This copy belongs in the live Milo configuration; changing this repository
does not update the n8n/ElevenLabs agent configuration.
