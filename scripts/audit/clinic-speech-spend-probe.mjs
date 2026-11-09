#!/usr/bin/env node
/**
 * Automated probe for audit ticket #100 (audit lead 3:
 * `clinic-speech-tts-spend-quota`), spec #96.
 *
 * Proves — against a disposable local Supabase sandbox stack running a
 * playback copy of the clinic-speech edge function (upstream URL substituted
 * with a LOCAL mock; dummy secrets) — that no application-level control
 * throttles, rejects, or delays visitor-driven TTS invokes:
 *
 *   - 50 sequential legit-shaped (anon `apikey` visitor path) invocations
 *     with text near the per-request 5000-character cap: every single one
 *     is accepted end-to-end (HTTP 200 + audio) and performs one paid-shaped
 *     upstream fetch.
 *   - the ONLY observed control is the per-request capacity cap itself:
 *     exactly 5000 chars is still accepted, 5001 is rejected in-function
 *     (400, no upstream fetch).
 *   - every acceptance forwards the upstream cost headers (`x-cost`,
 *     `x-request-id`), so operator spend per invoke is observable.
 *
 * Run: node scripts/audit/clinic-speech-spend-probe.mjs
 * Requires (fails closed when missing):
 *   SUPABASE_TEST_URL        - the sandbox stack's API URL (must be loopback)
 *   SUPABASE_TEST_ANON_KEY   - the sandbox stack's anon key.
 *
 * The embedded mock upstream binds a local port (MOCK_PORT, default 58326)
 * the playback copy points at; no network call can ever be paid for.
 * Sandbox setup (documented in the #100 evidence comment): supabase
 * config.toml with dummy `BLAND_API_KEY`/`BLAND_VOICE_ID` secrets and the
 * [functions.clinic-speech] verify_jwt pin, playback copy of the function.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const PROBE_STACK_URL = process.env.SUPABASE_TEST_URL;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;

const configProblem =
  !PROBE_STACK_URL ? 'SUPABASE_TEST_URL must be set'
    : !ANON_KEY ? 'SUPABASE_TEST_ANON_KEY must be set'
      : !['localhost', '127.0.0.1', '::1'].includes(String(new URL(PROBE_STACK_URL).hostname))
        ? 'SUPABASE_TEST_URL must be loopback'
        : null;
if (configProblem) {
  console.error(`clinic-speech-spend-probe: ${configProblem}.`);
  process.exit(1);
}

const FUNCTION_URL = `${PROBE_STACK_URL.replace(/\/$/, '')}/functions/v1/clinic-speech`;
const MOCK_PORT = Number(process.env.MOCK_PORT ?? 58326);
const MOCK_PATH = '/mock/v2/tts';
const MOCK_COST = '0.0161';
const NEAR_CAP_CHARS = 4999; // text sent in the 50-loop (near the 5000 cap)
const SEQUENTIAL_INVOKES = 50;
const MAX_INVOKABLE_MS = 15000; // any single call longer than this looks throttled

const results = [];
const record = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

// ---------------------------------------------------------------- mock ----
// In-process stand-in for the paid upstream: counts/hits, timestamps, and
// returns shaped cost headers the playback handler forwards.
const mockLog = [];
const server = http.createServer((req, res) => {
  if (req.url !== MOCK_PATH) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'mock: unexpected upstream path' }));
    return;
  }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let textChars = 0;
    try {
      const parsed = JSON.parse(body);
      textChars = parsed?.text?.length ?? 0;
    } catch { /* malformed only if the handler under test corrupts bodies */ }
    mockLog.push({
      hits: mockLog.length + 1,
      at: Date.now(),
      bodyChars: textChars,
      authorization: req.headers.authorization ?? null,
    });
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'x-cost': MOCK_COST,
      'x-model': 'probe-model-1',
      'x-request-id': `hit-${mockLog.length}`,
      'x-voice-id': 'probe-voice',
      'x-sample-rate': '48000',
      'x-latency': '240',
    });
    res.end(Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]));
  });
});
server.listen(MOCK_PORT, '127.0.0.1');

// ------------------------------------------------------------ invoke ------
const invoke = (text) => new Promise((resolve, reject) => {  const started = Date.now();
  const req = http.request(
    FUNCTION_URL,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        apikey: ANON_KEY, // visitor path: anon key, no Authorization bearer
      },
    },
    (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          started,
          duration: Date.now() - started,
          headers: res.headers,
          isAudio: body.subarray(0, 4).toString('latin1') === 'RIFF',
          text: body.toString('utf8').slice(0, 200),
        });
      });
    },
  );
  req.on('error', reject);
  req.end(JSON.stringify({ text }));
});
const waitForMock = () => new Promise((resolve, reject) => {
  server.on('listening', resolve);
  server.on('error', reject);
});

try {
  console.log(`probe stack: ${FUNCTION_URL}`);
  console.log(`mock upstream: 127.0.0.1:${MOCK_PORT}${MOCK_PATH} (embedded, no paid network)`);

  // Fail fast and clear when the mock port is held instead of letting the
  // first invoke crash into an unhandled bind error.
  await waitForMock();

  // Warmup: boot the edge-runtime worker before timing anything.
  const warmup = await invoke('warmup probe text');
  if (warmup.status === 503) {
    throw new Error(`function is not configured (got 503: ${warmup.text.trim()}) — is the playback copy loaded with dummy secrets?`);
  }
  record(
    'warmup: playback handler + upstream mapping live (200 audio, cost header forwarded)',
    warmup.status === 200 && warmup.isAudio && warmup.headers['x-cost'] === MOCK_COST,
    `status ${warmup.status}, ${warmup.duration}ms`,
  );
  if (warmup.status !== 200) {
    throw new Error(`warmup failed: status ${warmup.status} body ${warmup.text.trim()}`);
  }

  // Sequential visitor-shaped invokes near the char cap: the laggard-free,
  // reject-free, dedup-free shape is the deliverable: every call accepted,
  // every call fetching upstream once.
  let worst = 0, failed = 0, throttled = 0, forwarded = 0;
  const durations = [];
  for (let i = 1; i <= SEQUENTIAL_INVOKES; i++) {
    const r = await invoke('a'.repeat(NEAR_CAP_CHARS));
    durations.push(r.duration);
    if (r.duration > worst) worst = r.duration;
    const okShape = r.status === 200 && r.isAudio;
    if (!okShape) failed += 1;
    if (r.status === 429 || /rate|quota|limit/i.test(r.text)) throttled += 1;
    if (r.headers['x-cost'] === MOCK_COST && /^hit-\d+$/.test(r.headers['x-request-id'] ?? '')) forwarded += 1;
    if (i % 10 === 0) {
      console.log(`  after ${i} invokes: fails=${failed}, forwarded=${forwarded}, worst=${worst}ms`);
    }
  }
  const mean = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;
  record(
    `no-throttle: ${SEQUENTIAL_INVOKES} sequential near-cap invokes all accepted end-to-end (no 429/5xx)`,
    failed === 0 && throttled === 0,
    `failures ${failed}, rate-limit responses ${throttled}`,
  );
  record(
    'no-throttle: every accepted invoke forwarded the upstream cost headers',
    forwarded === SEQUENTIAL_INVOKES,
    `forwarded ${forwarded}/${SEQUENTIAL_INVOKES}`,
  );
  record(
    'no-throttle: no invoke was delayed into a throttling shape',
    worst <= MAX_INVOKABLE_MS && mean < MAX_INVOKABLE_MS / 10,
    `mean ${mean.toFixed(0)}ms, worst ${worst}ms`,
  );
  // The mean bound is deliberately 10x tighter than the single-call bound so a
  // systemic added-delay control fails this record even if each call squeaks
  // under the single-call ceiling.

  // The ONLY per-invoker shaping is the static per-request text cap.
  const atCap = await invoke('a'.repeat(5000));
  record(
    'per-request cap: 5000 characters exactly still accepted (one paid fetch)',
    atCap.status === 200 && atCap.isAudio,
    `status ${atCap.status}`,
  );
  const overCap = await invoke('a'.repeat(5001));
  record(
    'per-request cap: 5001 characters rejected in-function with no upstream fetch',
    overCap.status === 400 && /5000 character limit/i.test(overCap.text),
    `status ${overCap.status}, body ${overCap.text.trim()}`,
  );

  // Final upstream-count invariant: one fetch per ACCEPTED invoke, none for
  // the over-cap rejection.
  const expected = 1 + SEQUENTIAL_INVOKES + 1; // warmup + loop + at-cap
  record(
    'upstream invariant: paid-fetch count == accepted-invoke count (no dedup, no rejection)',
    mockLog.length === expected,
    `mock hits ${mockLog.length}, expected ${expected}`,
  );
  record(
    'upstream invariant: every fetch carried the operator dummy key',
    mockLog.every((h) => /dummy/.test(h.authorization ?? '')),
    `authorization present on ${mockLog.filter((h) => /dummy/.test(h.authorization ?? '')).length}/${mockLog.length} hits`,
  );
  record(
    'upstream invariant: requests are per-call, near-cap body forwarded verbatim',
    mockLog.filter((h) => h.bodyChars >= NEAR_CAP_CHARS).length === SEQUENTIAL_INVOKES + 1,
    `${mockLog.filter((h) => h.bodyChars >= NEAR_CAP_CHARS).length} near-cap fetches out of ${mockLog.length} total hits`,
  );

  if (process.env.MOCK_LOG_OUT) {
    fs.writeFileSync(
      path.resolve(process.env.MOCK_LOG_OUT),
      JSON.stringify(mockLog, null, 2),
    );
  }
} finally {
  server.close();
}

const passed = results.filter(Boolean).length;
console.log(`\nclinic-speech-spend-probe: ${passed}/${results.length} checks passed.`);
process.exitCode = passed === results.length ? 0 : 1;
