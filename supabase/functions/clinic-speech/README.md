# clinic-speech

Supabase Edge Function that converts clinic chat replies to WAV using Bland's
`POST /v2/tts` endpoint. The Bland API key and live voice UUID are read from
server-side function secrets and are never sent to the browser.

Configure and deploy:

```sh
supabase secrets set BLAND_API_KEY=... BLAND_VOICE_ID=...
supabase functions deploy clinic-speech
```

`BLAND_VOICE_ID` must identify an accessible, live BTTS-2 or BTTS-3 voice.
The function accepts `{ "text": "..." }`, enforces Bland's 5,000-character
limit, and requests a buffered WAV response. It preserves Bland's HTTP status,
error body, and relevant response headers. Audio is not saved by Bland's v2
route; this function only returns it to the caller.
