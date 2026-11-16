# In-chat ElevenLabs voice session

This public, origin-restricted Edge Function mints a short-lived signed URL for
the website chat. The ElevenLabs API key never leaves Supabase. The endpoint
uses the existing service-role-only fixed-window limiter: 5 requests per IP
per minute and 120 requests globally per minute.

Set these separate Supabase Edge Function secrets for the public website agent:

- `ELEVENLABS_CHAT_API_KEY` — API key for the public chat agent account.
- `ELEVENLABS_CHAT_AGENT_ID` — that account's `agent_...` identifier.
- `CHAT_ALLOWED_ORIGINS` — optional comma-separated origins; the production
  Pure Smile origin and local Vite development origins are accepted by default.

Enable signed-URL authentication for this agent in ElevenLabs. This function
requires the agent to accept authenticated sessions and returns only a
short-lived signed URL. It is independent of the staff copilot's
`ELEVENLABS_API_KEY` and `ELEVENLABS_STAFF_AGENT_ID` secrets.
