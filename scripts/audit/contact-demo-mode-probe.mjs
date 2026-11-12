#!/usr/bin/env node
/**
 * Automated probe for audit ticket #105 (audit lead 8:
 * `src/pages/Contact.tsx:demo-mode-fake-success`), spec #96.
 *
 * Settles — with the repo's ONE build pipeline — whether a shipped build can
 * run the Contact form in demo mode (claiming "Message Sent!" while dropping
 * the submission), and records the sibling contrast (Booking fails honestly
 * on the same build shape).
 *
 * The decisive fact the audit named is a build-environment variable set,
 * invisible in source. This probe proves the mechanism at build level:
 *
 *   build A (no VITE_* env, no .env* files):
 *     - the compiled bundle carries NO value for
 *       VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY (Vite replaces the
 *       access sites with literals), so the
 *       `supabase && isDemoMode` gate in src/lib/supabase.ts compiles to
 *       a form that can only evaluate to `supabase = null`,
 *       `isDemoMode = true` — demo mode is the only
 *       reachable configuration in that bundle, where Contact's submit path
 *       is the setSuccess(true) branch (before any insert) and Booking's is
 *       the honest disabled error;
 *     - the SAME bundle contains the fake-success renderer ('Message Sent!')
 *       and the sibling honest strings (booking disabled notice) so both
 *       routes' shapes exist in one artifact.
 *   build B (sentinel VITE_* env):  the sentinel URL/key ARE baked into the
 *     bundle, proving the same gate code flips whole-BUILD on the env vars
 *     (nothing else distinguishes the builds).
 *
 * dist/ is a throwaway build output (gitignored): it is wiped before, and in
 * the always-running cleanup. Fails closed if any .env* file exists at the
 * repo root (values could leak into the build; .env.example is a tolerated
 * template name), and is not wired into any npm suite.
 *
 * The runtime counterpart (submit on the /contact route of the no-env preview
 * build → the success screen renders while no contact_messages row can exist;
 * /booking on the same build → the honest disabled error) is observed against
 * this same build-A bundle served via `vite preview` and posted on issue #105
 * as the Stage 1 evidence comment.
 *
 * Run: node scripts/audit/contact-demo-mode-probe.mjs
 * No env is required: this probe is repo-pure (no stack, no keys).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Repo root: derive from this file's location (scripts/audit/), so the probe
// audits the repo it lives in rather than whatever directory it was launched
// from.
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST = path.join(REPO, 'dist');
const ASSETS = path.join(DIST, 'assets');
const SENTINEL_URL = `https://probe-${crypto.randomBytes(4).toString('hex')}.supabase.co`;
const SENTINEL_ANON_KEY = `probe-${crypto.randomBytes(4).toString('hex')}-anon-key`;
const FAKE_SUCCESS_STRING = 'Message Sent!';
const BOOKING_HONEST_STRING = 'disabled until live schedule data';
const BOOKING_WHATSAPP_FALLBACK = 'contact us via WhatsApp';

const results = [];
const record = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

// fail-closed precondition (checked ONCE per run): any .env* file at the repo
// root could leak values into the build (vite build in production mode loads
// .env, .env.local, .env.production and .env.production.local). .env.example
// is a non-secret template by convention and is the only tolerated name.
const failClosedOnEnvFiles = () => {
  const envFiles = fs.readdirSync(REPO)
    .filter((f) => f.startsWith('.env') && f !== '.env.example');
  if (envFiles.length > 0) {
    record('no .env* files at the repo root (fail-closed build-cleanliness precondition)', false,
      `found: ${envFiles.join(', ')} — remove or rename before this probe`);
    return false;
  }
  record('no .env* files at the repo root (fail-closed build-cleanliness precondition)', true,
    'none found (.env.example-tolerant)');
  return true;
};

const buildCommand = (label, extraEnv, sentinel) => {
  const env = { ...process.env, ...extraEnv };
  for (const k of Object.keys(env)) if (k.startsWith('VITE_')) delete env[k];
  if (sentinel) {
    env.VITE_SUPABASE_URL = SENTINEL_URL;
    env.VITE_SUPABASE_ANON_KEY = SENTINEL_ANON_KEY;
  }
  fs.rmSync(DIST, { recursive: true, force: true });
  let buildError = null;
  try {
    const cmd = process.platform === 'win32'
      ? { file: 'cmd.exe', args: ['/d', '/s', '/c', 'npm run build'] }
      : { file: 'npm', args: ['run', 'build'] };
    execFileSync(cmd.file, cmd.args, { cwd: REPO, env, encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    buildError = error;
  }
  if (buildError !== null) {
    record(`${label}: npm run build succeeds`, false, String(buildError).slice(0, 200));
    return false;
  }
  record(`${label}: npm run build succeeds`, true, '');

  // Guarded asset collection: a "successful" build with no readable JS bundle
  // must record a FAIL, not throw mid-run or hand back an empty js blob that
  // would let the absence assertions pass vacuously.
  let js = '';
  try {
    const bundleFiles = fs.readdirSync(ASSETS).filter((f) => f.endsWith('.js'));
    if (bundleFiles.length === 0) {
      record(`${label}: the build emitted a runnable JS bundle`, false, `no *.js files under ${path.relative(REPO, ASSETS)} — cannot assert anything about an empty bundle`);
      return false;
    }
    js = bundleFiles.map((f) => fs.readFileSync(path.join(ASSETS, f), 'utf8')).join('\n');
    if (js.length < 10000) {
      record(`${label}: the build emitted a runnable JS bundle`, false, `bundle suspiciously small (${js.length} bytes) — aborting rather than asserting against a stub`);
      return false;
    }
    record(`${label}: the build emitted a runnable JS bundle`, true, `${bundleFiles.length} JS chunk(s), ${js.length} bytes total`);
  } catch (error) {
    record(`${label}: the build emitted a runnable JS bundle`, false, `bundle unreadable: ${String(error).slice(0, 160)}`);
    return false;
  }
  return js;
};

/** Assert the whole bundle speaks the expected gate shape for one build. */
const assertBundle = (label, js, expectSentinel) => {
  // Vite replaces import.meta.env ACCESS SITES with literals at build time, so
  // "no Supabase env values baked" is the absence of any value-carrying
  // context for the VITE_SUPABASE_* keys (and of any unreplaced access site
  // the define step failed to take over). It passes identically on the
  // sentinel build — the sentinel bake below is what discriminates.
  const noSupabaseEnvValueBaked = !/VITE_SUPABASE_(URL|ANON_KEY)\s*:/.test(js)
    && !js.includes('import.meta.env');
  const fakeSuccessBaked = js.includes(FAKE_SUCCESS_STRING);
  const bookingHonestBaked = js.includes(BOOKING_HONEST_STRING)
    && js.includes(BOOKING_WHATSAPP_FALLBACK);
  const sentinelBaked = js.includes(SENTINEL_URL) && js.includes(SENTINEL_ANON_KEY);

  if (expectSentinel) {
    record(`${label}: sentinel VITE_* values baked at the access sites`, sentinelBaked,
      sentinelBaked ? `${SENTINEL_URL} + anon key present verbatim (import.meta.env?.VITE_* sites replaced by literals)` : 'sentinel values absent');
  } else {
    record(`${label}: no VITE_SUPABASE_URL/ANON_KEY value baked into the bundle`, noSupabaseEnvValueBaked,
      'no value-carrying VITE_SUPABASE_* context and no unreplaced import.meta.env access site'
        + ` (${FAKE_SUCCESS_STRING} and sibling honest strings both present)`);
    record(`${label}: bundled Contact fake-success renderer + sibling honest Booking strings (one artifact)`,
      fakeSuccessBaked && bookingHonestBaked,
      `${fakeSuccessBaked ? `'${FAKE_SUCCESS_STRING}' present` : `'${FAKE_SUCCESS_STRING}' MISSING`}, ${bookingHonestBaked ? 'booking honest strings present' : 'booking honest strings MISSING'}`);
  }
  return { noSupabaseEnvValueBaked, fakeSuccessBaked, bookingHonestBaked, sentinelBaked };
};

try {
  // Re-runs must be safe: wipe any previous build output first.
  fs.rmSync(DIST, { recursive: true, force: true });

  // Fail-closed precondition: when it fails, no builds are run and the
  // structured FAIL already recorded ends the run (summary + non-zero exit).
  if (failClosedOnEnvFiles()) {
    // ---------------- build A: no VITE_* env (the audit lead's concern) -------
    const jsA = buildCommand('build A (no VITE_* env)', {}, false);
    if (typeof jsA === 'string') {
      assertBundle('build A (no VITE_* env)', jsA, false);
    }

    // ---------------- build B: sentinel env (proves the gate is env-driven) ---
    const jsB = buildCommand('build B (sentinel VITE_* env)', {}, true);
    if (typeof jsB === 'string') {
      assertBundle('build B (sentinel VITE_* env)', jsB, true);
    }
  }
} finally {
  // ---------------- cleanup (always runs) -----------------------------------
  try {
    fs.rmSync(DIST, { recursive: true, force: true });
    record('cleanup: build output (dist/) removed and not left behind', !fs.existsSync(DIST), 'dist/ is gitignored; wiped before and after the run');
  } catch (error) {
    record('cleanup: build output (dist/) removed and not left behind', false, String(error));
  }
}

const passed = results.filter(Boolean).length;
console.log(`\ncontact-demo-mode-probe: ${passed}/${results.length} checks passed.`);
process.exitCode = passed === results.length ? 0 : 1;
