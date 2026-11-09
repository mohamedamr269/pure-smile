#!/usr/bin/env node
/**
 * Automated probe for audit ticket #103 (audit lead 6:
 * `staff.login.error-message-enumeration`), spec #96.
 *
 * Settles — on one disposable local Supabase stack — whether the auth
 * provider's login error surface is an email-enumeration oracle: is the
 * failure for (a) registered email + wrong password distinguishable from
 * (b) unregistered email + any password, and does enabling email
 * confirmations add a supplementary distinguishable outcome?
 *
 *   leg 1 (repo config, mailer autoconfirm):  register a test user, then
 *             capture the HTTP status + error code + message for both
 *             pairs and record whether they unify ("invalid credentials"
 *             family) or distinguish, with the exact strings.
 *   leg 2 (confirmations enabled):  the repo config governs
 *             enable_confirmations=false; the provider's behavior under the
 *             confirmations-enabled posture is mapped locally — NOT a
 *             hosted-parity claim — by recreating ONLY the auth container
 *             with GOTRUE_MAILER_AUTOCONFIRM=false (verified env read-back),
 *             so a fresh signup stays unconfirmed and the supplementary
 *             distinction — if any — is captured for registered+correct
 *             password, registered+wrong password, and the unregistered
 *             pair. The original captured env is restored and verified in
 *             the always-running cleanup (three restore attempts allowed).
 *
 * Probe rows (auth.users) are swept in the finally phase; the leak check
 * must report zero. Fails closed when probe env is missing. Not wired
 * into any npm suite.
 *
 * Run: node scripts/audit/staff-login-error-enumeration-probe.mjs
 * Requires (fails closed when missing):
 *   SUPABASE_TEST_URL          - the disposable stack's API URL (loopback)
 *   SUPABASE_TEST_ANON_KEY     - its anon key (signup + token grant)
 *   SUPABASE_TEST_PROJECT_ID   - its supabase project id (docker container
 *                                supabase_db_<id> provides psql; the auth
 *                                container is recreated by the leg)
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const BASE = process.env.SUPABASE_TEST_URL;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const PROJECT_ID = process.env.SUPABASE_TEST_PROJECT_ID;

const configProblem =
  !BASE ? 'SUPABASE_TEST_URL must be set'
    : !ANON_KEY ? 'SUPABASE_TEST_ANON_KEY must be set'
      : !PROJECT_ID ? 'SUPABASE_TEST_PROJECT_ID must be set'
        : !['localhost', '127.0.0.1', '::1'].includes(String(new URL(BASE).hostname))
          ? 'SUPABASE_TEST_URL must be loopback'
          : null;
if (configProblem) {
  console.error(`staff-login-error-enumeration-probe: ${configProblem}.`);
  process.exit(1);
}

const URL_BASE = BASE.replace(/\/$/, '');
const AUTH_CONTAINER = `supabase_auth_${PROJECT_ID}`;
const DB_CONTAINER = `supabase_db_${PROJECT_ID}`;
const EMAIL_DOMAIN = 'example.com';
const EMAIL_MARKER = `probe-email-`;
const EMAIL_LIKE = `${EMAIL_MARKER}%@${EMAIL_DOMAIN}`;
const RUN_TAG = crypto.randomBytes(3).toString('hex');
const REQUEST_TIMEOUT_MS = 30000;
const HEALTH_POLL_MS = 500;
const HEALTH_POLLS = 60; // bounded best-effort wait (~30 s + per-poll timeouts)
const RESTART_ATTEMPTS = 3;

const results = [];
const record = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const note = (label, detail) => {
  console.log(`NOTE  ${label}${detail ? `  ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const postJson = (url, payload) => new Promise((resolve, reject) => {
  const req = http.request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: ANON_KEY },
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({
      status: res.statusCode ?? 0,
      body: Buffer.concat(chunks).toString('utf8'),
    }));
  });
  req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`timed out after ${REQUEST_TIMEOUT_MS} ms`)));
  req.on('error', reject);
  req.end(JSON.stringify(payload));
});

/** psql on the probe stack. */
const psql = (sql) => execFileSync('docker', [
  'exec', '-i', DB_CONTAINER, 'psql', '-U', 'supabase_admin', '-d', 'postgres',
  '-t', '-A', '-q', '-v', 'ON_ERROR_STOP=1',
], { encoding: 'utf8', input: sql });

/** Delete probe auth users (safe even mid-flight). Cascades to identities. */
const sweepUsers = () => psql(`delete from auth.users where email like '${EMAIL_LIKE}';`);
const leakCheck = () => Number(psql(`select count(*) from auth.users where email like '${EMAIL_LIKE}';`).trim());

/** Parse a GoTrue error response into { code, msg } (null-safe). */
const parseError = (response) => {
  try {
    const parsed = JSON.parse(response.body);
    const code = parsed.error_code ?? parsed.code ?? null;
    const msg = parsed.msg ?? parsed.error_description ?? parsed.error?.message ?? parsed.message ?? null;
    return typeof code === 'string' || typeof msg === 'string' ? { code, msg } : null;
  } catch {
    return null;
  }
};

/** POST /auth/v1/signup — returns parsed JSON on 2xx, else the raw outcome. */
const signup = async (email, password) => {
  const response = await postJson(`${URL_BASE}/auth/v1/signup`, { email, password });
  let parsed = null;
  try { parsed = JSON.parse(response.body); } catch { /* captured raw */ }
  return { response, parsed };
};

/** POST /auth/v1/token (password grant) — the login surface under test. */
const login = (email, password) => postJson(`${URL_BASE}/auth/v1/token?grant_type=password`, { email, password });

/** Capture/record one login pair outcome. Returns the parsed error. */
const capturePair = (label) => async ({ email, password }) => {
  const response = await login(email, password);
  const error = parseError(response);
  const outcome = error ? `HTTP ${response.status} code=${JSON.stringify(error.code)} msg=${JSON.stringify(error.msg)}`
    : `HTTP ${response.status} body=${response.body.slice(0, 120)}`;
  note(label, outcome);
  // PASS iff the outcome was captured well enough to build the verdict on:
  // a 4xx/5xx status with a parseable provider error envelope.
  record(`${label}: login outcome captured`, error !== null && response.status >= 400, outcome);
  return error;
};

/** The auth container's env, as [KEY=VALUE] strings. */
const readAuthEnv = () => execFileSync('docker', [
  'inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', AUTH_CONTAINER,
], { encoding: 'utf8' }).split('\n').map((l) => l.trim()).filter((l) => l.includes('='));

const authEnvValue = (pairs, key) => {
  const hit = pairs.find((p) => p.startsWith(`${key}=`));
  return hit === undefined ? null : hit.slice(key.length + 1);
};

/** Capture the auth container's image reference (before any stop/rm). */
const readAuthImage = () => execFileSync('docker', [
  'inspect', '--format', '{{.Config.Image}}', AUTH_CONTAINER,
], { encoding: 'utf8' }).trim();

/**
 * Stop + remove the auth container and recreate it from the given env
 * pairs with the captured image: same network, alias, user, cmd and
 * restart policy the disposable stack itself uses (no volumes, no ports).
 */
const recreateAuth = (envPairs, image) => {
  for (const pair of envPairs) {
    if (!pair.includes('=')) throw new Error(`env pair without '=': ${pair.slice(0, 40)}`);
    if (pair.includes('\n')) throw new Error(`env pair contains a newline: ${pair.slice(0, 40)}`);
  }
  const envFile = path.join(os.tmpdir(), `auth-env-${RUN_TAG}-${crypto.randomBytes(3).toString('hex')}.env`);
  fs.writeFileSync(envFile, envPairs.join('\n') + '\n');
  try {
    execFileSync('docker', ['stop', '-t', '20', AUTH_CONTAINER], { encoding: 'utf8' });
    execFileSync('docker', ['rm', AUTH_CONTAINER], { encoding: 'utf8' });
    execFileSync('docker', [
      'run', '-d',
      '--name', AUTH_CONTAINER,
      '--network', `supabase_network_${PROJECT_ID}`,
      '--network-alias', 'auth',
      '--restart', 'unless-stopped',
      '--user', 'supabase',
      '--env-file', envFile,
      image,
      'auth',
    ], { encoding: 'utf8' });
  } finally {
    fs.rmSync(envFile, { force: true });
  }
};

const authHealthy = async () => {
  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(`${URL_BASE}/auth/v1/health`, { method: 'GET' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.setTimeout(5000, () => req.destroy(new Error('health timed out')));
      req.on('error', reject);
      req.end();
    });
    return response.status === 200;
  } catch {
    return false;
  }
};

const waitAuthHealthy = async () => {
  for (let attempt = 0; attempt < HEALTH_POLLS; attempt++) {
    if (await authHealthy()) return true;
    await sleep(HEALTH_POLL_MS);
  }
  return false;
};

let originalEnv = null;
// Any recreateAuth call (flip or a failed flip after rm) means the stack's
// auth container must be restored with the captured env before we exit;
// restoreAuth clears the flag on success and the finally block re-tries
// whenever the flag is still set.
let authTampered = false;
let authImage = null;

const restoreAuth = async () => {
  let restored = false;
  let lastError = '';
  for (let attempt = 0; attempt < RESTART_ATTEMPTS && !restored; attempt++) {
    try {
      recreateAuth(originalEnv, authImage);
      authTampered = false;
      if (await waitAuthHealthy()) {
        restored = true;
      } else {
        lastError = 'auth /health did not return 200 within the wait budget';
      }
    } catch (error) {
      lastError = String(error);
    }
  }
  record('leg 2 teardown: auth restored to the captured original env and healthy', restored,
    restored
      ? 'stop/rm/run with the captured original env succeeded; healthy=true'
      : `RESTORE INCOMPLETE — ${lastError} — recreate the auth container manually before further probes`);
};

try {
  // Re-runs must be safe: sweep any probe users from an earlier run first.
  sweepUsers();

  // ---------------- leg 1: repo config (mailer autoconfirm) -----------------
  const emailA = `${EMAIL_MARKER}a-${RUN_TAG}@${EMAIL_DOMAIN}`;
  const fixture = await signup(emailA, 'correct-horse-1');
  const registeredOk = fixture.response.status === 200 && (fixture.parsed?.user?.id || fixture.parsed?.id);
  record('leg 1 (repo config, autoconfirm): test user registered', Boolean(registeredOk),
    `HTTP ${fixture.response.status} ${registeredOk ? 'confirmed (session issued)' : fixture.response.body.slice(0, 120)}`);
  const pairA1 = await capturePair('leg 1 pair (a): registered + wrong password')({
    email: emailA, password: 'wrong-password-1',
  });
  const emailB = `${EMAIL_MARKER}absent-${RUN_TAG}@${EMAIL_DOMAIN}`;
  const pairB1 = await capturePair('leg 1 pair (b): unregistered + any password')({
    email: emailB, password: 'whatever-1',
  });
  const leg1Unified = pairA1?.code === pairB1?.code && pairA1?.msg === pairB1?.msg;
  note('leg 1 classification (autoconfirm)',
    leg1Unified ? 'UNIFIED — both pairs carry the same error code + message' : 'DISTINCT — the two pairs differ');

  // ---------------- leg 2: confirmations enabled (hosted contrast) ----------
  originalEnv = readAuthEnv();
  const originalAutoconfirm = authEnvValue(originalEnv, 'GOTRUE_MAILER_AUTOCONFIRM');
  let flipped = false;
  if (originalEnv.length === 0) {
    record('leg 2 precondition: auth container env captured', false, 'docker inspect returned no env');
  } else if (originalAutoconfirm === null) {
    record('leg 2 precondition: GOTRUE_MAILER_AUTOCONFIRM present', false, 'key missing in auth container env');
  } else {
    authImage = readAuthImage();
    const flippedEnv = originalEnv.map((p) => p.startsWith('GOTRUE_MAILER_AUTOCONFIRM=')
      ? 'GOTRUE_MAILER_AUTOCONFIRM=false'
      : p);
    let recreationError = null;
    try {
      recreateAuth(flippedEnv, authImage);
      authTampered = true;
    } catch (error) {
      // The rm may have succeeded even if the run failed: the stack is now
      // missing its auth container — the restore below must bring it back.
      authTampered = true;
      recreationError = error;
    }
    record('leg 2 precondition: auth container recreated with autoconfirm=false', recreationError === null,
      `${recreationError === null ? 'recreated' : String(recreationError).slice(0, 160)}`);
    if (recreationError === null) {
      const healthy = await waitAuthHealthy();
      const envReadBack = readAuthEnv().find((p) => p.startsWith('GOTRUE_MAILER_AUTOCONFIRM='));
      const flippedReadBack = healthy && envReadBack === 'GOTRUE_MAILER_AUTOCONFIRM=false';
      flipped = flippedReadBack;
      record('leg 2 precondition: auth healthy after recreate with autoconfirm=false', flippedReadBack,
        `healthy=${healthy}, env read-back: ${envReadBack ?? 'GOTRUE_MAILER_AUTOCONFIRM missing'}`);
    }

    if (flipped) {
      const emailC = `${EMAIL_MARKER}c-${RUN_TAG}@${EMAIL_DOMAIN}`;
      const fixtureC = await signup(emailC, 'correct-horse-1');
      const createdC = fixtureC.response.status === 200 && (fixtureC.parsed?.user?.id || fixtureC.parsed?.id)
        && fixtureC.parsed?.access_token == null;
      record('leg 2 (confirmations enabled): fresh signup stays unconfirmed', createdC,
        `HTTP ${fixtureC.response.status} ${createdC ? 'no access_token (needs confirmation)' : fixtureC.response.body.slice(0, 120)}`);

      const pairA2 = await capturePair('leg 2 pair (a): registered + wrong password')({
        email: emailC, password: 'wrong-password-2',
      });
      const pairA2confirmed = await capturePair('leg 2 pair (a-confirmed): registered + CORRECT password (unconfirmed)')({
        email: emailC, password: 'correct-horse-1',
      });
      const pairB2 = await capturePair('leg 2 pair (b): unregistered + any password')({
        email: emailB, password: 'whatever-2',
      });
      const leg2Unified = pairA2?.code === pairB2?.code && pairA2?.msg === pairB2?.msg;
      note('leg 2 classification (confirmations enabled)',
        `${leg2Unified ? 'UNIFIED — registered+wrong and unregistered carry the same error' : 'DISTINCT — registered+wrong and unregistered differ'}`
        + ` | registered+wrong -> ${JSON.stringify(pairA2)} | registered+correct(unconfirmed) -> ${JSON.stringify(pairA2confirmed)} | unregistered -> ${JSON.stringify(pairB2)}`);

      // Supplementary mapping sanity: confirming the user in DB makes the
      // correct-password login succeed, proving the only blocker was
      // email confirmation itself. (Only email_confirmed_at is touched:
      // nulling the stored confirmation_token breaks GoTrue's login query
      // with a 500, so the natural token value stays in place.)
      psql(`update auth.users set email_confirmed_at = now() where email = '${emailC}';`);
      const confirmedLogin = await login(emailC, 'correct-horse-1');
      const confirmedOk = confirmedLogin.status === 200;
      record('leg 2 mapping sanity: confirmed user logs in with correct password', confirmedOk,
        `HTTP ${confirmedLogin.status} code=${parseError(confirmedLogin)?.code ?? 'none'}`);
    }
  }

} finally {
  // ---------------- cleanup (always runs) -----------------------------------
  try {
    if (authTampered) await restoreAuth();
  } catch (error) {
    record('leg 2 teardown: auth restored to the captured original env and healthy', false,
      `restore attempt failed: ${String(error).slice(0, 160)}`);
  }
  try {
    sweepUsers();
    const leak = leakCheck();
    record('cleanup: no probe auth users remain', leak === 0, `auth.users like '${EMAIL_LIKE}': ${leak}`);
  } catch (error) {
    record('cleanup: no probe auth users remain', false, String(error));
  }
}

const passed = results.filter(Boolean).length;
console.log(`\nstaff-login-error-enumeration-probe: ${passed}/${results.length} checks passed.`);
process.exitCode = passed === results.length ? 0 : 1;
