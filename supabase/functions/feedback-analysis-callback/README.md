# Feedback analysis callback (issue #163)

Server-to-server endpoint used by the clinic's feedback analysis pipeline:

```text
POST https://<project-ref>.supabase.co/functions/v1/feedback-analysis-callback
```

The Supabase gateway JWT check is disabled for this function because the
pipeline is not a Supabase user. Every request must instead send the dedicated
`x-feedback-analysis-secret` header. Configure `FEEDBACK_ANALYSIS_CALLBACK_SECRET`
as an Edge Function secret (use a long random value, at least 32 characters).
The endpoint also uses the platform-provided `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY`; neither secret belongs in the browser or workflow
payload.

Example request:

```sh
curl -X POST "$SUPABASE_URL/functions/v1/feedback-analysis-callback" \
  -H "Content-Type: application/json" \
  -H "x-feedback-analysis-secret: $FEEDBACK_ANALYSIS_CALLBACK_SECRET" \
  -d '{
    "feedback_code": "FB-2026-K7QM2X4P",
    "sentiment_score": 0.82,
    "satisfaction_label": "positive",
    "issue_categories": ["waiting_time", "staff"],
    "issue_summary": "Patients praised the staff and noted a short wait.",
    "severity": "low"
  }'
```

`sentiment_score` is in `[0, 1]`; `satisfaction_label` is `positive`, `neutral`,
or `negative`; `issue_categories` contains unique values from `waiting_time`,
`staff`, `doctor_communication`, `facilities`, `pricing`, `cleanliness`, and
`other`; `severity` is `none`, `low`, `medium`, `high`, or `critical`; the
control-character-free `issue_summary` is at most 2,000 characters.

On success, the function atomically writes/upserts `feedback_analysis` and sets
the matching `feedback_submissions.processing_status` to `analyzed`. Repeating
a valid callback updates that analysis row and returns `duplicate: true`.
Original submission fields are never modified. Direct client access to the
analysis table is denied by RLS and grants.

Responses use safe machine codes: `401 unauthorized`, `400` for invalid payloads,
`404 not_found` for an unknown code, `413 body_too_large`, and `503 unavailable`
for missing configuration or database failures.
