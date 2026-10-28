// Demo-clinic configuration (issue #6).
//
// Fictional SHOWCASE setup for the existing catalog doctor and service in
// this repository only. These are NOT real clinic details: nothing here is
// real patient data, a real schedule, or a real staff person.
//
// It configures the *existing* public catalog rows for showcase booking:
//   * teeth-cleaning keeps duration 45 minutes and gains a 10-minute buffer
//   * teeth-cleaning becomes eligible for dr-mariam-ahmed
//   * weekly hours Sat-Thu 10:00-22:00 Africa/Cairo (DB weekday 0=Sunday)
//   * optional showcase staff accounts (issue #11): one RECEPTIONIST and one
//     ADMINISTRATOR, provisioned by the operator through the Supabase Auth
//     admin API + roster rows with explicit server-authoritative roles
//
// Hard safety lines:
//   * never creates appointments, patients, contact messages,
//     schedule exceptions, or new doctor/service catalog rows
//   * never hard-codes or prints secrets (passwords, service keys)
//   * never resets the password of an existing account
//   * never defaults, guesses, or lets a client self-assign a staff role:
//     roles live in the operator-provisioned staff_members row only
//   * remote execution is opt-in and valid only for the expected project
//     ref; without it, only a local Supabase stack is accepted
//
// Everything is idempotent, and `rollback` reverses the schedule/service
// changes (row-addressed, never whole-table wipes).
//
// CLI:
//   node supabase/demo/setup-demo-clinic.mjs plan
//   node supabase/demo/setup-demo-clinic.mjs setup
//   node supabase/demo/setup-demo-clinic.mjs rollback
//   node supabase/demo/setup-demo-clinic.mjs remove-staff-account

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Expected linked project. Remote execution only ever passes the guard for
// this ref (changing it is a deliberate, reviewed edit).
export const EXPECTED_PROJECT_REF = 'ctjexgtwgmubkhxvjuow';

export const LOCAL_SUPABASE_URL = 'http://127.0.0.1:54321';

// Showcase values (fictional, display-only).
export const DEMO = {
  doctor: 'dr-mariam-ahmed',
  service: 'teeth-cleaning',
  durationMinutes: 45,
  bufferMinutes: 10,
  hourStart: '10:00:00',
  hourEnd: '22:00:00',
  // 0=Sunday .. 6=Saturday; Friday (5) is omitted.
  weekdays: [0, 1, 2, 3, 4, 6],
};

// ---------------------------------------------------------------------------
// Target resolution and guard
// ---------------------------------------------------------------------------

export function isRemoteSupabaseUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  const isLocal =
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
    url.port === '54321' &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '';
  return !isLocal;
}

export function projectRefFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.pathname === '/' &&
      url.search === '' &&
      url.hash === '' &&
      url.hostname.endsWith('.supabase.co')
    ) {
      const ref = url.hostname.slice(0, -'.supabase.co'.length);
      return /^[a-z0-9]{20}$/.test(ref) ? ref : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Guard connection-target safety.
 * @param {{ url?: string, allowRemote?: boolean }} opts
 * @returns {{ mode: 'local'|'remote', url: string }}
 */
export function resolveTarget({ url, allowRemote = false } = {}) {
  const target = url || LOCAL_SUPABASE_URL;
  const remote = isRemoteSupabaseUrl(target);

  if (!remote) return { mode: 'local', url: target };

  if (!allowRemote) {
    throw new Error(
      `Refusing remote target ${target}.\n` +
        'Without an explicit opt-in only a local Supabase stack is allowed ' +
        `(${LOCAL_SUPABASE_URL}).\n` +
        'To opt in deliberately, pass --remote (or set DEMO_ALLOW_REMOTE=1).',
    );
  }

  const ref = projectRefFromUrl(target);
  if (ref !== EXPECTED_PROJECT_REF) {
    throw new Error(
      `Refusing remote target ${target}: its project ref does not match the ` +
        `expected demo project (${EXPECTED_PROJECT_REF}).`,
    );
  }
  return { mode: 'remote', url: target };
}

// ---------------------------------------------------------------------------
// Plan construction (pure; executable against an injected/mocked client)
// ---------------------------------------------------------------------------

export const WEEKLY_ROWS = DEMO.weekdays.map((weekday) => ({
  doctor_slug: DEMO.doctor,
  weekday,
  starts_at_local: DEMO.hourStart,
  ends_at_local: DEMO.hourEnd,
}));

export async function captureDemoSnapshot(client) {
  const service = await expectOne(
    client.from('services').select('duration_minutes,buffer_minutes').eq('slug', DEMO.service).limit(1),
    `service ${DEMO.service}`,
  );
  const { data: eligibility, error: eligibilityError } = await client
    .from('doctor_services')
    .select('doctor_slug,service_slug')
    .eq('doctor_slug', DEMO.doctor)
    .eq('service_slug', DEMO.service);
  if (eligibilityError) throw new Error(`read eligibility: ${eligibilityError.message}`);

  return {
    service: {
      duration_minutes: service.duration_minutes,
      buffer_minutes: service.buffer_minutes,
    },
    eligibilityExists: (eligibility ?? []).length > 0,
  };
}

function stateDirectory() {
  const base = process.env.LOCALAPPDATA || join(homedir(), '.local', 'share');
  return join(base, 'clinic-connect-demo-state');
}

function statePathFor(target) {
  const ref = projectRefFromUrl(target.url) ?? 'local';
  return join(stateDirectory(), `${ref}.json`);
}

async function readSavedSnapshot(target) {
  try {
    return JSON.parse(await readFile(statePathFor(target), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function saveSnapshotIfMissing(target, state) {
  const file = statePathFor(target);
  await mkdir(stateDirectory(), { recursive: true });
  try {
    await writeFile(file, JSON.stringify(state, null, 2), { flag: 'wx' });
    return state;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const prior = await readSavedSnapshot(target);
    if (!prior) throw new Error('Could not preserve the demo setup snapshot.');
    return prior;
  }
}

async function persistSetupState(target, state) {
  const file = statePathFor(target);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state, null, 2), { flag: 'w' });
  await rename(temp, file);
}

async function clearSavedSnapshot(target) {
  await rm(statePathFor(target), { force: true });
}

async function expectOne(query, label) {
  const { data, error } = await query;
  if (error) throw new Error(`${label}: ${error.message}`);
  if (!data || data.length === 0) {
    throw new Error(
      `${label}: row not found. The demo doctor/service must already exist in ` +
        'the public catalog (they are seeded by the catalog migrations).',
    );
  }
  return data[0];
}

async function assertOk(result, label) {
  const { error } = await result;
  if (error) throw new Error(`${label}: ${error.message}`);
}

/**
 * The schedule/service mutations, as op objects carrying their own undo.
 * Undo deletes only the exact rows this setup introduced.
 */
export function buildPlan() {
  return [
    {
      key: 'service',
      name: `service ${DEMO.service}: buffer = ${DEMO.bufferMinutes} min, duration verified at ${DEMO.durationMinutes} min (never altered)`,
      async run(client) {
        const existing = await expectOne(
          client.from('services').select('duration_minutes,buffer_minutes').eq('slug', DEMO.service).limit(1),
          `service ${DEMO.service}`,
        );
        if (existing.duration_minutes !== DEMO.durationMinutes) {
          throw new Error(
            `Service ${DEMO.service} has duration ${existing.duration_minutes ?? 'unset'} min, expected ` +
              `${DEMO.durationMinutes} min. Setup never changes the service duration.`,
          );
        }
        await assertOk(
          client.from('services').update({ buffer_minutes: DEMO.bufferMinutes }).eq('slug', DEMO.service),
          'set service buffer',
        );
      },
      async undo(client, snapshot) {
        const current = await expectOne(
          client.from('services').select('duration_minutes,buffer_minutes').eq('slug', DEMO.service).limit(1),
          `service ${DEMO.service}`,
        );
        if (current.duration_minutes !== snapshot.service.duration_minutes) {
          throw new Error('Service duration changed since setup; refusing to overwrite it during rollback.');
        }
        if (current.buffer_minutes !== DEMO.bufferMinutes && current.buffer_minutes !== snapshot.service.buffer_minutes) {
          throw new Error('Service buffer changed since setup; refusing to overwrite it during rollback.');
        }
        if (current.buffer_minutes === snapshot.service.buffer_minutes) return;
        await assertOk(
          client.from('services').update({ buffer_minutes: snapshot.service.buffer_minutes }).eq('slug', DEMO.service),
          'unset service buffer',
        );
      },
    },
    {
      key: 'eligibility',
      name: `eligibility: ${DEMO.doctor} offers ${DEMO.service}`,
      async run(client) {
        const { data, error } = await client
            .from('doctor_services')
            .insert({ doctor_slug: DEMO.doctor, service_slug: DEMO.service }, { ignoreDuplicates: true })
            .select('doctor_slug,service_slug');
        if (error) throw new Error(`insert eligibility: ${error.message}`);
        return { inserted: (data ?? []).length > 0 };
      },
      async undo(client, snapshot, created) {
        if (snapshot.eligibilityExists || !created.eligibility?.inserted) return;
        await assertOk(
          client
            .from('doctor_services')
            .delete()
            .eq('doctor_slug', DEMO.doctor)
            .eq('service_slug', DEMO.service),
          'remove eligibility',
        );
      },
    },
    {
      key: 'weeklyHours',
      name: `weekly hours: weekdays [${DEMO.weekdays.join(', ')}] ${DEMO.hourStart}-${DEMO.hourEnd} Africa/Cairo (Friday omitted)`,
      async run(client) {
        const { data, error } = await client
          .from('doctor_weekly_hours')
          .insert(WEEKLY_ROWS, { ignoreDuplicates: true })
          .select('id');
        if (error) throw new Error(`insert weekly hours: ${error.message}`);
        return { ids: (data ?? []).map((row) => row.id).filter(Boolean) };
      },
      async undo(client, snapshot, created) {
        // Use returned row IDs so rows deleted/recreated or otherwise changed
        // by a staff member after setup are not removed by rollback.
        for (const id of created.weeklyHours?.ids ?? []) {
          await assertOk(
            client
              .from('doctor_weekly_hours')
              .delete()
              .eq('id', id)
              .eq('doctor_slug', DEMO.doctor)
              .eq('starts_at_local', DEMO.hourStart)
              .eq('ends_at_local', DEMO.hourEnd),
            `delete weekly hours row (${id})`,
          );
        }
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// Runner (injected client so tests run without any network)
// ---------------------------------------------------------------------------

export async function runPlan({ client, plan = buildPlan(), log = () => {}, onUndoState = async () => {} }) {
  const created = {};
  for (const op of plan) {
    log(`+ ${op.name}`);
    const undoToken = await op.run(client);
    if (undoToken !== undefined) created[op.key] = undoToken;
    await onUndoState(created);
  }
  log('Demo schedule/service configuration applied.');
  return created;
}

export async function rollbackPlan({ client, snapshot, created = {}, plan = buildPlan(), log = () => {} }) {
  if (!snapshot) throw new Error('Rollback requires the saved pre-setup snapshot.');
  for (const op of [...plan].reverse()) {
    log(`- undo: ${op.name}`);
    await op.undo(client, snapshot, created);
  }
  log('Demo schedule/service configuration removed.');
}

export function mergeUndoState(previous = {}, current = {}) {
  const merged = { ...previous, ...current };
  if (previous.eligibility?.inserted || current.eligibility?.inserted) {
    merged.eligibility = { inserted: true };
  } else if (previous.eligibility || current.eligibility) {
    merged.eligibility = { inserted: false };
  }
  const ids = new Set([
    ...(previous.weeklyHours?.ids ?? []),
    ...(current.weeklyHours?.ids ?? []),
  ]);
  if (ids.size > 0 || previous.weeklyHours || current.weeklyHours) {
    merged.weeklyHours = { ids: [...ids] };
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Showcase staff accounts (issue #11): operator-provisioned, role-bound
// ---------------------------------------------------------------------------

// Server-authoritative roles (mirrors the staff_members.check constraint).
// RLS enforces them; this script only ever WRITES the role the operator
// asked for. 'receptionist' may run patient/appointment workflows;
// 'administrator' can additionally administer doctors, services, and
// schedules. Since pre-#11 the legacy showcase account had every staff
// power, so it provisions as 'administrator' for backward compatibility.
export const SHOWCASE_ROLES = {
  legacyStaff: 'administrator',
  reception: 'receptionist',
  admin: 'administrator',
};

const SHOWCASE_ACCOUNTS = {
  legacy: {
    emailEnv: 'DEMO_STAFF_EMAIL',
    passwordEnv: 'DEMO_STAFF_PASSWORD',
    role: SHOWCASE_ROLES.legacyStaff,
    displayName: 'Demo Front Desk (showcase, not a real employee)',
  },
  reception: {
    emailEnv: 'DEMO_RECEPTION_EMAIL',
    passwordEnv: 'DEMO_RECEPTION_PASSWORD',
    role: SHOWCASE_ROLES.reception,
    displayName: 'Demo Receptionist (showcase, not a real employee)',
  },
  admin: {
    emailEnv: 'DEMO_ADMIN_EMAIL',
    passwordEnv: 'DEMO_ADMIN_PASSWORD',
    role: SHOWCASE_ROLES.admin,
    displayName: 'Demo Clinic Administrator (showcase, not a real person)',
  },
};

/**
 * Validate one optional credential pair (email present -> password needed).
 * Values are never defaulted, hard-coded, or printed.
 */
export function validateOptionalStaffCredentials(
  { skip = false, email, password, emailEnv = 'DEMO_STAFF_EMAIL', passwordEnv = 'DEMO_STAFF_PASSWORD' },
) {
  if (!skip && email && !password) {
    throw new Error(`${emailEnv} is set but ${passwordEnv} is missing; refusing partial account setup.`);
  }
  if (!skip && !email && password) {
    throw new Error(`${passwordEnv} is set but ${emailEnv} is missing; refusing partial account setup.`);
  }
}

/**
 * Map the operator's environment to the showcase accounts to provision:
 * at most the three documented accounts, each with its fixed, explicit
 * role. Refuses partial pairs and one e-mail covering two accounts.
 * @returns {{ skipped: true } | { skipped: false, accounts: Array<{
 *   kind: 'legacy' | 'reception' | 'admin', email: string, password: string,
 *   role: 'receptionist' | 'administrator', displayName: string,
 * }>}}
 */
export function resolveShowcaseAccounts({
  skip = false,
  legacyEmail,
  legacyPassword,
  receptionEmail,
  receptionPassword,
  adminEmail,
  adminPassword,
} = {}) {
  if (skip) return { skipped: true };

  const hasLegacyCredentials = Boolean(legacyEmail || legacyPassword);
  const hasRoleSpecificCredentials = Boolean(
    receptionEmail || receptionPassword || adminEmail || adminPassword,
  );
  if (hasLegacyCredentials && hasRoleSpecificCredentials) {
    throw new Error(
      'Do not mix DEMO_STAFF_* with role-specific showcase credentials; use either the legacy pair or the receptionist/administrator pairs.',
    );
  }

  const values = {
    legacy: { email: legacyEmail, password: legacyPassword },
    reception: { email: receptionEmail, password: receptionPassword },
    admin: { email: adminEmail, password: adminPassword },
  };

  const accounts = [];
  const owner = new Map(); // lower-cased email -> kind, so one inbox cannot carry two accounts
  for (const kind of ['legacy', 'reception', 'admin']) {
    const spec = SHOWCASE_ACCOUNTS[kind];
    const { email, password } = values[kind];
    validateOptionalStaffCredentials({
      skip: false,
      email,
      password,
      emailEnv: spec.emailEnv,
      passwordEnv: spec.passwordEnv,
    });
    if (!email) continue;
    const key = email.toLowerCase();
    if (owner.has(key)) {
      throw new Error(
        `${spec.emailEnv} repeats the e-mail of ${SHOWCASE_ACCOUNTS[owner.get(key)].emailEnv}; ` +
          'each showcase account needs its own inbox.',
      );
    }
    owner.set(key, kind);
    accounts.push({ kind, email, password, role: spec.role, displayName: spec.displayName });
  }
  return { skipped: false, accounts };
}

/**
 * Create one showcase auth account, or reuse an existing one only when the
 * reuse is explicitly confirmed. NEVER resets an existing account's
 * password.
 */
export async function ensureDemoStaffAccount({ client, email, password, allowExisting = false }) {
  if (!email || !password) {
    throw new Error(
      'Set DEMO_RECEPTION_EMAIL / DEMO_ADMIN_EMAIL (or DEMO_STAFF_EMAIL) plus the matching ' +
        'password env values (required values are never defaulted, hard-coded, or printed).',
    );
  }

  const listed = await client.auth.admin.listUsers({ perPage: 1000 });
  if (listed.error) throw new Error(`auth admin: ${listed.error.message}`);
  const match = listed.data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());

  if (match) {
    if (!allowExisting) {
      throw new Error(
        `An auth user for ${email} already exists. Passwords are never reset by this tool.\n` +
          'Review the account first, then re-run with DEMO_ALLOW_EXISTING_ACCOUNT=1 ' +
          'to register it in the staff roster as-is.',
      );
    }
    return { created: false, userId: match.id };
  }

  const created = await client.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    app_metadata: { demo_showcase: true },
  });
  if (created.error) throw new Error(`create demo staff user: ${created.error.message}`);
  return { created: true, userId: created.data.user.id };
}

export async function registerStaffRow({ client, userId, displayName, role }) {
  if (!userId) throw new Error('Registration requires an auth user id (none resolved).');
  if (role !== 'receptionist' && role !== 'administrator') {
    throw new Error(
      "A showcase staff row requires an explicit role 'receptionist' or 'administrator'; " +
        'it is never defaulted or self-claimed.',
    );
  }
  const { error } = await client
    .from('staff_members')
    .insert({ user_id: userId, display_name: displayName, role }, { ignoreDuplicates: true });
  if (error) throw new Error(`register staff row: ${error.message}`);

  // Role safety: the roster row is the server-authoritative source. If this
  // auth user is ALREADY on the roster with a different role, keep that row
  // untouched and refuse — granting or dropping powers silently (or while a
  // reused account is being registered "as-is") is an operator SQL decision
  // made consciously, never a setup side effect.
  const { data: row, error: readError } = await client
    .from('staff_members')
    .select('role')
    .eq('user_id', userId)
    .maybeSingle();
  if (readError) throw new Error(`read staff row role: ${readError.message}`);
  if (row && row.role !== role) {
    throw new Error(
      `A roster row for this account already carries role '${row.role}'; this setup asks for ` +
        `'${role}'. The stored role is kept as-is — change it deliberately via SQL ` +
        `(update public.staff_members set role = ...) as the operator.`,
    );
  }
}

/**
 * All distinct showcase accounts named in the environment (any of
 * DEMO_STAFF_EMAIL / DEMO_RECEPTION_EMAIL / DEMO_ADMIN_EMAIL). The same
 * inbox set on two variables is removed once.
 */
export function resolveRemovalEmails({ legacyEmail, receptionEmail, adminEmail } = {}) {
  const emails = [];
  const seen = new Set();
  for (const email of [legacyEmail, receptionEmail, adminEmail]) {
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    emails.push(email);
  }
  return emails;
}

/**
 * Documented account-removal path: deletes the roster row and the auth user.
 * Requires an explicit confirmation (DEMO_REMOVE_ACCOUNT=1) in addition to
 * the normal target guard.
 */
export async function removeDemoStaffAccount({ client, email, confirmed }) {
  if (!confirmed) {
    throw new Error(
      'Account removal is destructive. Re-run with DEMO_REMOVE_ACCOUNT=1 to confirm.',
    );
  }
  if (!email) {
    throw new Error(
      'Set DEMO_STAFF_EMAIL (or DEMO_RECEPTION_EMAIL / DEMO_ADMIN_EMAIL) to identify the account.',
    );
  }

  const listed = await client.auth.admin.listUsers({ perPage: 1000 });
  if (listed.error) throw new Error(`auth admin: ${listed.error.message}`);
  const match = listed.data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase());
  if (!match) throw new Error(`No auth user found for ${email}.`);
  if (match.app_metadata?.demo_showcase !== true) {
    throw new Error(
      'Refusing to delete an account this script did not create. Remove its staff_members row manually if access should be revoked.',
    );
  }

  const { error: rosterError } = await client
    .from('staff_members')
    .delete()
    .eq('user_id', match.id);
  if (rosterError) throw new Error(`delete staff row: ${rosterError.message}`);

  const removed = await client.auth.admin.deleteUser(match.id);
  if (removed.error) throw new Error(`delete auth user: ${removed.error.message}`);
  return { deleted: true, userId: match.id };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage:
  node supabase/demo/setup-demo-clinic.mjs plan                 # intended steps, no network
  node supabase/demo/setup-demo-clinic.mjs setup                # apply schedule/service config (+ showcase accounts)
  node supabase/demo/setup-demo-clinic.mjs rollback             # remove the schedule/service config
  node supabase/demo/setup-demo-clinic.mjs remove-staff-account # delete showcase auth users (DEMO_REMOVE_ACCOUNT=1)

Environment (all credentials are read from env, never hard-coded or printed):
  SUPABASE_URL                  target URL; default is the local stack (${LOCAL_SUPABASE_URL})
  SUPABASE_SERVICE_KEY          service key of that target
  DEMO_ALLOW_REMOTE=1           opt in to the linked remote project (ref-guarded)
  DEMO_RECEPTION_EMAIL / DEMO_RECEPTION_PASSWORD   showcase receptionist account
  DEMO_ADMIN_EMAIL / DEMO_ADMIN_PASSWORD           showcase clinic administrator account
  DEMO_STAFF_EMAIL / DEMO_STAFF_PASSWORD        legacy single account (provisions as administrator)
  DEMO_ALLOW_EXISTING_ACCOUNT=1 register an existing auth user without touching its password
  DEMO_REMOVE_ACCOUNT=1         confirm remove-staff-account (one run removes every configured inbox)
  DEMO_SKIP_STAFF_ACCOUNT=1     schedule/service only (no account steps)`;

function describeHost(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
}

function logLine(message) {
  process.stdout.write(`${message}\n`);
}

export function isDirectRun(argv = process.argv) {
  const entry = argv[1];
  if (!entry) return false;
  return entry.replace(/\\/g, '/').endsWith('supabase/demo/setup-demo-clinic.mjs');
}

export async function run(target, command, log = logLine) {
  // Resolve account requests BEFORE any network/client work: partial or
  // ambiguous credential setups must fail fast, never halfway.
  let showcase = null;
  if (command === 'setup') {
    showcase = resolveShowcaseAccounts({
      skip: process.env.DEMO_SKIP_STAFF_ACCOUNT === '1',
      legacyEmail: process.env.DEMO_STAFF_EMAIL,
      legacyPassword: process.env.DEMO_STAFF_PASSWORD,
      receptionEmail: process.env.DEMO_RECEPTION_EMAIL,
      receptionPassword: process.env.DEMO_RECEPTION_PASSWORD,
      adminEmail: process.env.DEMO_ADMIN_EMAIL,
      adminPassword: process.env.DEMO_ADMIN_PASSWORD,
    });
  }
  const { createClient } = await import('@supabase/supabase-js');
  const serviceKey = process.env.SUPABASE_SERVICE_KEY;
  if (!serviceKey) throw new Error('SUPABASE_SERVICE_KEY is required (never hard-coded).');
  const client = createClient(target.url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  if (command === 'setup') {
    const saved = await readSavedSnapshot(target);
    const state = saved ?? await saveSnapshotIfMissing(target, {
      snapshot: await captureDemoSnapshot(client),
      created: {},
    });
    await runPlan({
      client,
      log,
      onUndoState: async (created) => {
        state.created = mergeUndoState(state.created, created);
        await persistSetupState(target, state);
      },
    });
    if (showcase.skipped) {
      logLine('Showcase accounts skipped by request (DEMO_SKIP_STAFF_ACCOUNT=1).');
    } else if (showcase.accounts.length === 0) {
      logLine(
        'No showcase account env values set (DEMO_RECEPTION_EMAIL / DEMO_ADMIN_EMAIL / ' +
          'DEMO_STAFF_EMAIL) — skipping account provisioning.',
      );
    } else {
      for (const account of showcase.accounts) {
        const { created, userId } = await ensureDemoStaffAccount({
          client,
          email: account.email,
          password: account.password,
          allowExisting: process.env.DEMO_ALLOW_EXISTING_ACCOUNT === '1',
        });
        await registerStaffRow({
          client,
          userId,
          displayName: account.displayName,
          role: account.role,
        });
        logLine(
          `Showcase ${account.role} account ${created ? 'created' : 'reused without touching its password'}; ` +
            'roster row ensured (idempotent).',
        );
      }
      logLine('Role boundaries are enforced by staff_members.role + RLS, not by these credentials.');
    }
    logLine('Demo configuration applied. Verify availability in the patient booking flow.');
  } else if (command === 'rollback') {
    const snapshot = await readSavedSnapshot(target);
    if (!snapshot) {
      throw new Error('No saved pre-setup snapshot exists on this machine; refusing an unsafe rollback.');
    }
    await rollbackPlan({ client, snapshot: snapshot.snapshot, created: snapshot.created, log });
    await clearSavedSnapshot(target);
    logLine('Showcase accounts are not removed here; see docs/booking/DEMO-SETUP.md.');
  } else if (command === 'remove-staff-account') {
    const removals = resolveRemovalEmails({
      legacyEmail: process.env.DEMO_STAFF_EMAIL,
      receptionEmail: process.env.DEMO_RECEPTION_EMAIL,
      adminEmail: process.env.DEMO_ADMIN_EMAIL,
    });
    if (removals.length === 0) {
      throw new Error(
        'Set DEMO_STAFF_EMAIL (or DEMO_RECEPTION_EMAIL / DEMO_ADMIN_EMAIL) to identify the account.',
      );
    }
    for (const email of removals) {
      await removeDemoStaffAccount({
        client,
        email,
        confirmed: process.env.DEMO_REMOVE_ACCOUNT === '1',
      });
    }
    logLine(`Showcase accounts removed: ${removals.length} (auth user + roster row each).`);
  }
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    logLine(USAGE);
    return 0;
  }
  if (argv.some((arg) => arg.startsWith('--') && arg !== '--remote')) {
    logLine(USAGE);
    return 1;
  }
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const [command = 'plan'] = positional;

  if (!['plan', 'setup', 'rollback', 'remove-staff-account'].includes(command)) {
    logLine(`Unknown command: ${command}`);
    logLine(USAGE);
    return 1;
  }

  let target;
  try {
    target = resolveTarget({
      url: process.env.SUPABASE_URL,
      allowRemote: process.env.DEMO_ALLOW_REMOTE === '1' || argv.includes('--remote'),
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }

  logLine(`Command: ${command}`);
  logLine(`Target: ${target.mode} (${describeHost(target.url)})`);

  if (command === 'plan') {
    for (const step of buildPlan().map((op) => op.name)) logLine(`  + ${step}`);
    logLine(
      '  + optional showcase receptionist account (needs DEMO_RECEPTION_EMAIL / DEMO_RECEPTION_PASSWORD)',
    );
    logLine(
      '  + optional showcase administrator account (needs DEMO_ADMIN_EMAIL / DEMO_ADMIN_PASSWORD)',
    );
    logLine(
      '  + optional legacy single showcase account (DEMO_STAFF_EMAIL / DEMO_STAFF_PASSWORD) provisions as administrator',
    );
    logLine('Nothing above runs without the explicit setup/rollback command.');
    return 0;
  }

  try {
    await run(target, command);
    return 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (isDirectRun()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code ?? 0;
    },
    (error) => {
      process.stderr.write(`Unexpected failure: ${error?.message ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
