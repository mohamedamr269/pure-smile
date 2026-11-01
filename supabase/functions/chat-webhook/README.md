# Chat webhook function

The public chat widget calls this function. It sends a JSON POST to the URL in
`CHAT_WEBHOOK_URL`; the webhook credentials stay in Supabase Edge Function
secrets and are never returned to the browser.

## Supabase secrets

- `CHAT_WEBHOOK_URL` — HTTPS webhook URL.
- `CHAT_WEBHOOK_HEADER_NAME` and `CHAT_WEBHOOK_HEADER_VALUE` — optional pair for
  provider authentication. Set both or leave both empty.
- `CHAT_ALLOWED_ORIGINS` — optional comma-separated exact website origins. The
  canonical Vercel origin (`https://pure-smile-clinic-egypt.vercel.app`) and
  localhost development origins are accepted by default.

## Request sent to the webhook

```json
{
  "session_id": "UUID",
  "sessionId": "UUID",
  "message_id": "UUID",
  "messageId": "UUID",
  "type": "text | voice | image",
  "content": "text or a validated base64 data URL",
  "text": "text messages also include this field",
  "chatInput": "text messages also include this field",
  "duration_seconds": 12
}
```

Only `duration_seconds` is sent for voice messages. Voice and image content is
limited to a 2 MB upload by the widget and validated again by the function.
Text is trimmed, non-empty, and at most 2,000 characters. The webhook should
return JSON with a `reply`, `output`, or `text` string, or a plain-text response.
The function waits up to 20 seconds and returns the response with the session,
incoming message, and reply message IDs.

The function does not execute SQL or build SQL from message content. It treats
all user content as data and only serializes it as JSON for the webhook.
