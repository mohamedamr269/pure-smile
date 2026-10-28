// Unit tests for the demo-clinic setup workflow (issue #6).
//
// These run with a fake client that records every call: no network, no
// Supabase project, no credentials. They cover the two safety axes the
// issue asked for:
//   * input/target safety (remote execution refused without opt-in, wrong
//     project ref refused, missing credentials refused)
//   * setup behavior      (which rows get written, idempotency, and that
//     rollback reverses exactly those rows, including Friday omission)

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const {
  resolveTarget,
  isRemoteSupabaseUrl,
  projectRefFromUrl,
  buildPlan,
  runPlan,
  rollbackPlan,
  captureDemoSnapshot,
  mergeUndoState,
  ensureDemoStaffAccount,
  removeDemoStaffAccount,
  validateOptionalStaffCredentials,
  resolveShowcaseAccounts,
  resolveRemovalEmails,
  registerStaffRow,
  SHOWCASE_ROLES,
  LOCAL_SUPABASE_URL,
  EXPECTED_PROJECT_REF,
  DEMO,
} = await import('../../supabase/demo/setup-demo-clinic.mjs');

// ---------------------------------------------------------------------------
// Fake supabase-js-style client: one awaitable chain object per `from()`.
// ---------------------------------------------------------------------------

function makeClient({
  services = [{ duration_minutes: DEMO.durationMinutes, buffer_minutes: null }],
  eligibility = [],
  hours = [],
  authUsers = [],
  staffRows = [], // roster rows for the staff_members role read-back: { user_id, role }
} = {}) {
  const calls = [];
  const fin = (table) => {
    let insertedValues;
    let lastEqValue;
    const self = {
      select: (cols) => {
        calls.push({ table, action: 'select', cols });
        return self;
      },
      eq: (col, value) => {
        calls.push({ table, action: 'eq', col, value });
        if (table === 'staff_members') lastEqValue = value;
        return self;
      },
      limit: () => self,
      // The registerStaffRow role read-back resolves through maybeSingle().
      maybeSingle: () => {
        const row = staffRows.find((r) => r.user_id === lastEqValue) ?? null;
        return Promise.resolve({ data: row, error: null });
      },
      update: (values) => {
        calls.push({ table, action: 'update', values });
        return self;
      },
      insert: (values, opts) => {
        insertedValues = values;
        calls.push({ table, action: 'insert', values, opts });
        return self;
      },
      delete: () => {
        calls.push({ table, action: 'delete' });
        return self;
      },
      // The plan awaits the builder directly (PostgREST-style thenable).
      then: (onF, onR) =>
        Promise.resolve(
          {
            data: insertedValues !== undefined && table === 'doctor_services'
              ? eligibility.some((row) =>
                row.doctor_slug === insertedValues.doctor_slug && row.service_slug === insertedValues.service_slug,
              ) ? [] : [insertedValues]
              : insertedValues !== undefined && table === 'doctor_weekly_hours'
                ? insertedValues
                  .filter((row) => !hours.some((existing) =>
                    existing.doctor_slug === row.doctor_slug &&
                    existing.weekday === row.weekday &&
                    existing.starts_at_local === row.starts_at_local &&
                    existing.ends_at_local === row.ends_at_local,
                  ))
                  .map((row) => ({ id: `hours-${row.weekday}` }))
                : table === 'services' ? services :
                  table === 'doctor_services' ? eligibility :
                  table === 'doctor_weekly_hours' ? hours : [],
            error: null,
          },
        ).then(onF, onR),
    };
    return self;
  };

  const client = {
    supabaseUrl: LOCAL_SUPABASE_URL,
    from: (table) => {
      calls.push({ table, action: 'from' });
      return fin(table);
    },
    auth: {
      admin: {
        listUsers: async () => ({ error: null, data: { users: authUsers } }),
        createUser: async (body) => {
          calls.push({ action: 'createUser', email: body.email, password: body.password, app_metadata: body.app_metadata });
          return { error: null, data: { user: { id: 'new-user-id' } } };
        },
        deleteUser: async (userId) => {
          calls.push({ action: 'deleteUser', userId });
          return { error: null, data: {} };
        },
      },
    },
  };
  return { client, calls };
}

const logs = [];
const log = (m) => logs.push(m);

// ---------------------------------------------------------------------------
// Target / input safety
// ---------------------------------------------------------------------------

describe('target safety: remote execution is opt-in', () => {
  test('only the local Supabase URL is accepted as local', () => {
    assert.equal(isRemoteSupabaseUrl('http://localhost:54321'), false);
    assert.equal(isRemoteSupabaseUrl('http://localhost:3000'), true);
    assert.throws(() => resolveTarget({ url: 'http://localhost:3000' }), /Refusing remote target/);
    assert.throws(() => resolveTarget({ url: 'not a URL' }), /Refusing remote target/);
  });

  test('localhost URL runs locally without any opt-in', () => {
    const target = resolveTarget({ url: 'http://127.0.0.1:54321', allowRemote: false });
    assert.equal(target.mode, 'local');
    assert.equal(target.url, 'http://127.0.0.1:54321');
  });

  test('missing URL falls back to the local stack, never the remote project', () => {
    const target = resolveTarget({});
    assert.equal(target.mode, 'local');
    assert.equal(target.url, LOCAL_SUPABASE_URL);
    assert.notEqual(target.url, EXPECTED_PROJECT_REF);
  });

  test('a hosted URL is refused without explicit opt-in', () => {
    const hosted = `https://${EXPECTED_PROJECT_REF}.supabase.co`;
    assert.throws(
      () => resolveTarget({ url: hosted, allowRemote: false }),
      /Refusing remote target/,
    );
  });

  test('explicit opt-in (allowRemote) admits the expected project ref', () => {
    const hosted = `https://${EXPECTED_PROJECT_REF}.supabase.co`;
    const target = resolveTarget({ url: hosted, allowRemote: true });
    assert.equal(target.mode, 'remote');
  });

  test('opt-in does not admit a foreign project ref', () => {
    const foreign = 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co';
    assert.throws(
      () => resolveTarget({ url: foreign, allowRemote: true }),
      /project ref does not match the expected demo project/,
    );
  });

  test('remote vs local URL classification distinguishes the two modes', () => {
    assert.equal(isRemoteSupabaseUrl('http://127.0.0.1:54321'), false);
    assert.equal(isRemoteSupabaseUrl('http://localhost:54321'), false);
    assert.equal(isRemoteSupabaseUrl(`https://${EXPECTED_PROJECT_REF}.supabase.co`), true);
    assert.equal(isRemoteSupabaseUrl('not a url'), true);
  });

  test('project ref extraction only accepts the 20-char hosted form', () => {
    assert.equal(projectRefFromUrl(`https://${EXPECTED_PROJECT_REF}.supabase.co`), EXPECTED_PROJECT_REF);
    assert.equal(projectRefFromUrl(`https://${EXPECTED_PROJECT_REF}.supabase.co/path`), null);
    assert.equal(projectRefFromUrl(`http://${EXPECTED_PROJECT_REF}.supabase.co`), null);
    assert.equal(projectRefFromUrl('http://127.0.0.1:54321'), null);
    assert.equal(projectRefFromUrl('https://tooshort.supabase.co'), null);
  });
});

// ---------------------------------------------------------------------------
// Plan content: exactly the showcase rows, nothing forbidden
// ---------------------------------------------------------------------------

describe('setup behavior', () => {
  test('snapshot captures the prior service buffer and eligibility state', async () => {
    const { client } = makeClient({
      services: [{ duration_minutes: 45, buffer_minutes: 15 }],
      eligibility: [{ doctor_slug: DEMO.doctor, service_slug: DEMO.service }],
      hours: [
        { weekday: 1, starts_at_local: '10:00:00', ends_at_local: '22:00:00' },
        { weekday: 5, starts_at_local: '10:00:00', ends_at_local: '22:00:00' },
      ],
    });
    assert.deepEqual(await captureDemoSnapshot(client), {
      service: { duration_minutes: 45, buffer_minutes: 15 },
      eligibilityExists: true,
    });
  });

  test('plan only touches services, eligibility, and weekly hours — no forbidden tables', async () => {
    const { client, calls } = makeClient();
    await runPlan({ client, log });
    const tables = [...new Set(calls.map((c) => c.table).filter(Boolean))];
    assert.deepEqual(tables.sort(), ['doctor_services', 'doctor_weekly_hours', 'services']);
    for (const forbidden of ['appointments', 'schedule_exceptions', 'contact_messages', 'staff_members']) {
      assert.ok(!tables.includes(forbidden), `${forbidden} must not be touched`);
    }
    assert.ok(!logs.join('\n').includes('password'), 'no credential in the log output');
  });

  test('buffer is set to 10 on the existing service row; duration untouched', async () => {
    const { client, calls } = makeClient();
    await runPlan({ client, log });
    const updates = calls.filter((c) => c.table === 'services' && c.action === 'update');
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].values, { buffer_minutes: DEMO.bufferMinutes });
  });

  test('eligibility and weekly-hours inserts use ignore-duplicates (idempotent re-run)', async () => {
    const { client, calls } = makeClient();
    await runPlan({ client });
    await runPlan({ client });
    for (const table of ['doctor_services', 'doctor_weekly_hours']) {
      const inserts = calls.filter((c) => c.table === table && c.action === 'insert');
      assert.equal(inserts.length, 2, `${table}: ran twice`);
      assert.deepEqual(inserts.map((i) => i.opts), [
        { ignoreDuplicates: true },
        { ignoreDuplicates: true },
      ]);
    }
  });

  test('rollback ownership records only rows returned as newly inserted', async () => {
    const { client } = makeClient({
      eligibility: [{ doctor_slug: DEMO.doctor, service_slug: DEMO.service }],
      hours: [{
        doctor_slug: DEMO.doctor,
        weekday: 6,
        starts_at_local: DEMO.hourStart,
        ends_at_local: DEMO.hourEnd,
      }],
    });
    let created;
    await runPlan({ client, onUndoState: async (undoState) => { created = { ...undoState }; } });
    assert.deepEqual(created.eligibility, { inserted: false });
    assert.deepEqual(created.weeklyHours, { ids: ['hours-0', 'hours-1', 'hours-2', 'hours-3', 'hours-4'] });
  });

  test('idempotent setup reruns retain rollback ownership from the first run', () => {
    const first = {
      eligibility: { inserted: true },
      weeklyHours: { ids: ['hour-a', 'hour-b'] },
    };
    const rerun = {
      eligibility: { inserted: false },
      weeklyHours: { ids: [] },
    };
    assert.deepEqual(mergeUndoState(first, rerun), first);
  });

  test('weekly hours cover weekdays [0,1,2,3,4,6] and omit Friday (5)', async () => {
    const { client, calls } = makeClient();
    await runPlan({ client, log });
    const rows = calls.find((c) => c.table === 'doctor_weekly_hours' && c.action === 'insert').values;
    assert.deepEqual(
      rows.map((r) => r.weekday).sort((a, b) => a - b),
      [0, 1, 2, 3, 4, 6],
    );
    for (const row of rows) {
      assert.equal(row.doctor_slug, 'dr-mariam-ahmed');
      assert.equal(row.starts_at_local, '10:00:00');
      assert.equal(row.ends_at_local, '22:00:00');
    }
  });

  test('rollback removes exactly the rows setup introduced, in reverse order', async () => {
    const plan = buildPlan();
    const { client, calls } = makeClient({ services: [{ duration_minutes: 45, buffer_minutes: 10 }] });
    await rollbackPlan({
      client,
      plan,
      log,
      snapshot: {
        service: { duration_minutes: DEMO.durationMinutes, buffer_minutes: null },
        eligibilityExists: false,
      },
      created: {
        eligibility: { inserted: true },
        weeklyHours: { ids: [0, 1, 2, 3, 4, 6].map((weekday) => `hours-${weekday}-0`) },
      },
    });

    const tableOrder = [...new Set(calls.map((c) => c.table).filter(Boolean))];
    assert.deepEqual(tableOrder, ['doctor_weekly_hours', 'doctor_services', 'services']);

    // Weekly-hours deletes are addressed by the IDs returned from this setup.
    const deletedHourIds = calls
      .filter((c) => c.table === 'doctor_weekly_hours' && c.col === 'id')
      .map((c) => c.value);
    assert.equal(deletedHourIds.length, 6);
    for (const row of calls.filter((c) => c.table === 'doctor_weekly_hours' && c.col === 'starts_at_local')) {
      assert.equal(row.value, '10:00:00');
    }

    // Eligibility row is deleted by its composite key only.
    const eligibilityDelete = calls.filter(
      (c) => c.table === 'doctor_services' && c.col,
    );
    assert.deepEqual(eligibilityDelete.map((c) => `${c.col}=${c.value}`), [
      'doctor_slug=dr-mariam-ahmed',
      'service_slug=teeth-cleaning',
    ]);

    // Buffer goes back to null (the pre-setup state in the linked project).
    const servicesUpdates = calls.filter(
      (c) => c.table === 'services' && c.action === 'update',
    );
    assert.deepEqual(servicesUpdates.map((c) => c.values), [{ buffer_minutes: null }]);
  });

  test('rollback restores prior buffer and preserves pre-existing eligibility and hours', async () => {
    const { client, calls } = makeClient({ services: [{ duration_minutes: 45, buffer_minutes: 10 }] });
    await rollbackPlan({
      client,
      snapshot: {
        service: { duration_minutes: DEMO.durationMinutes, buffer_minutes: 20 },
        eligibilityExists: true,
      },
    });
    assert.deepEqual(
      calls.filter((call) => call.table === 'services' && call.action === 'update').map((call) => call.values),
      [{ buffer_minutes: 20 }],
    );
    assert.equal(calls.filter((call) => call.table === 'doctor_services' && call.action === 'delete').length, 0);
    assert.deepEqual(
      calls.filter((call) => call.table === 'doctor_weekly_hours' && call.action === 'delete').length,
      0,
    );
  });

  test('setup refuses a service whose duration drifted from the showcase value', async () => {
    const { client } = makeClient({ services: [{ duration_minutes: 60 }] });
    await assert.rejects(() => runPlan({ client }), /duration 60 min, expected 45 min/);
  });

  test('a missing catalog service row is refused, never silently re-created', async () => {
    const { client } = makeClient({ services: [] });
    await assert.rejects(() => runPlan({ client }), /row not found/);
  });

  test('an unset or changed service duration is refused without mutation', async () => {
    for (const duration of [null, 60]) {
      const { client, calls } = makeClient({ services: [{ duration_minutes: duration, buffer_minutes: null }] });
      await assert.rejects(() => runPlan({ client }), /Setup never changes the service duration/);
      assert.ok(!calls.some((call) => call.action === 'update' && call.values?.duration_minutes));
    }
  });
});

// ---------------------------------------------------------------------------
// Demo staff account (Supabase Auth admin API)
// ---------------------------------------------------------------------------

describe('demo staff account (Supabase Auth admin API)', () => {
  test('optional credentials can be skipped, but a partial account setup is refused', () => {
    assert.doesNotThrow(() => validateOptionalStaffCredentials({}));
    assert.doesNotThrow(() => validateOptionalStaffCredentials({ skip: true, email: 'demo@example.local' }));
    assert.throws(
      () => validateOptionalStaffCredentials({ email: 'demo@example.local' }),
      /DEMO_STAFF_PASSWORD is missing/,
    );
  });

  test('user is created through the admin API with email_confirm and the env password', async () => {
    const { client, calls } = makeClient({ authUsers: [] });
    const { created, userId } = await ensureDemoStaffAccount({
      client,
      email: 'demo-staff@example.local',
      password: 'pulse-demo-password-77',
      allowExisting: false,
    });
    assert.equal(created, true);
    assert.equal(userId, 'new-user-id');
    const sent = calls.find((c) => c.action === 'createUser');
    assert.equal(sent.email, 'demo-staff@example.local');
    assert.equal(sent.password, 'pulse-demo-password-77'); // passed to the API, never logged
    assert.deepEqual(sent.app_metadata, { demo_showcase: true });
    assert.ok(!logs.some((l) => l.includes('pulse-demo-password')));
  });

  test('an existing account can be registered WITHOUT touching its password', async () => {
    const { client, calls } = makeClient({
      authUsers: [{ id: 'exists-id', email: 'demo-staff@example.local' }],
    });
    const result = await ensureDemoStaffAccount({
      client,
      email: 'demo-staff@example.local',
      password: 'pulse-demo-password-77',
      allowExisting: true,
    });
    assert.equal(result.created, false);
    assert.equal(result.userId, 'exists-id');
    assert.ok(!calls.some((c) => c.action === 'createUser'), 'no re-create / password reset');
  });

  test('an existing account is refused unless reuse is explicitly confirmed', async () => {
    const { client } = makeClient({ authUsers: [{ id: 'exists-id', email: 'x@y.local' }] });
    await assert.rejects(
      () =>
        ensureDemoStaffAccount({ client, email: 'x@y.local', password: 'whatever-pw-1', allowExisting: false }),
      /Passwords are never reset by this tool/,
    );
  });

  test('missing credentials fail loudly, never silently default to a hard-coded secret', async () => {
    const { client } = makeClient();
    await assert.rejects(
      () => ensureDemoStaffAccount({ client, email: '', password: '' }),
      /never defaulted, hard-coded, or printed/,
    );
  });

  test('account removal deletes the roster row then the auth user, only when confirmed', async () => {
    const { client: refused } = makeClient({ authUsers: [{ id: 'u1', email: 'demo-staff@example.local' }] });
    await assert.rejects(
      () => removeDemoStaffAccount({ client: refused, email: 'demo-staff@example.local', confirmed: false }),
      /DEMO_REMOVE_ACCOUNT=1/,
    );

    const { client: existingAccount } = makeClient({ authUsers: [{ id: 'u1', email: 'demo-staff@example.local' }] });
    await assert.rejects(
      () => removeDemoStaffAccount({ client: existingAccount, email: 'demo-staff@example.local', confirmed: true }),
      /did not create/,
    );

    const { client, calls } = makeClient({ authUsers: [{ id: 'u1', email: 'demo-staff@example.local', app_metadata: { demo_showcase: true } }] });
    const result = await removeDemoStaffAccount({ client, email: 'demo-staff@example.local', confirmed: true });
    assert.equal(result.deleted, true);
    assert.deepEqual(calls, [
      { table: 'staff_members', action: 'from' },
      { table: 'staff_members', action: 'delete' },
      { table: 'staff_members', action: 'eq', col: 'user_id', value: 'u1' },
      { action: 'deleteUser', userId: 'u1' },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Showcase roles (issue #11): two operator-provisioned accounts
// ---------------------------------------------------------------------------

describe('showcase role mapping (issue #11)', () => {
  test('DEMO_STAFF_EMAIL stays the legacy administrator account for compatibility', () => {
    assert.equal(SHOWCASE_ROLES.legacyStaff, 'administrator');
    assert.equal(SHOWCASE_ROLES.reception, 'receptionist');
    assert.equal(SHOWCASE_ROLES.admin, 'administrator');
  });

  test('the environment maps to the receptionist + administrator showcase accounts', () => {
    const resolved = resolveShowcaseAccounts({
      receptionEmail: 'rec@example.local',
      receptionPassword: 'pw-reception-1',
      adminEmail: 'admin@example.local',
      adminPassword: 'pw-admin-1',
    });
    assert.equal(resolved.skipped, false);
    assert.deepEqual(
      resolved.accounts.map((a) => `${a.kind}:${a.email}:${a.role}`),
      ['reception:rec@example.local:receptionist', 'admin:admin@example.local:administrator'],
    );
    assert.deepEqual(
      resolved.accounts.map((a) => a.displayName.includes('showcase') || a.displayName.includes('Reception') || a.displayName.includes('Administrator')),
      [true, true],
    );
  });

  test('a partial credential pair is refused and names the offending variable', () => {
    assert.throws(
      () => resolveShowcaseAccounts({ receptionEmail: 'rec@example.local' }),
      /DEMO_RECEPTION_EMAIL is set but DEMO_RECEPTION_PASSWORD is missing/,
    );
    assert.throws(
      () => resolveShowcaseAccounts({ adminEmail: 'admin@example.local' }),
      /DEMO_ADMIN_EMAIL is set but DEMO_ADMIN_PASSWORD is missing/,
    );
    assert.throws(
      () => resolveShowcaseAccounts({ receptionPassword: 'pw-reception-1' }),
      /DEMO_RECEPTION_PASSWORD is set but DEMO_RECEPTION_EMAIL is missing/,
    );
  });

  test('legacy single-account credentials cannot be combined with two-role credentials', () => {
    assert.throws(
      () => resolveShowcaseAccounts({
        legacyEmail: 'legacy@example.local',
        legacyPassword: 'legacy-password',
        receptionEmail: 'rec@example.local',
        receptionPassword: 'reception-password',
      }),
      /Do not mix DEMO_STAFF_\* with role-specific showcase credentials/,
    );
  });

  test('the same inbox cannot carry two showcase accounts', () => {
    assert.throws(
      () =>
        resolveShowcaseAccounts({
          receptionEmail: 'same@example.local',
          receptionPassword: 'pw-1',
          adminEmail: 'SAME@example.local',
          adminPassword: 'pw-2',
        }),
      /same e-mail as DEMO_RECEPTION_EMAIL|repeats the e-mail of DEMO_RECEPTION_EMAIL/,
    );
  });

  test('skipping or providing nothing is a clean no-op for the account steps', () => {
    assert.deepEqual(resolveShowcaseAccounts({}), { skipped: false, accounts: [] });
    assert.deepEqual(resolveShowcaseAccounts({ skip: true, adminEmail: 'a@b.local' }), { skipped: true });
    assert.doesNotThrow(() => validateOptionalStaffCredentials({ skip: true, email: 'x@y.local' }));
  });

  test('custom env variable names flow into the partial-setup refusal message', () => {
    assert.throws(
      () => validateOptionalStaffCredentials({ email: 'a@b.local', emailEnv: 'DEMO_TEST_A', passwordEnv: 'DEMO_TEST_B' }),
      /DEMO_TEST_A is set but DEMO_TEST_B is missing/,
    );
  });
});

describe('roster registration with an explicit server-authoritative role', () => {
  test('a role is required; never defaulted or silently chosen', async () => {
    const { client, calls } = makeClient();
    await assert.rejects(() => registerStaffRow({ client, userId: 'u1', displayName: 'X' }), /explicit role/);
    await assert.rejects(
      () => registerStaffRow({ client, userId: 'u1', displayName: 'X', role: 'owner' }),
      /explicit role/,
    );
    assert.ok(!calls.some((c) => c.action === 'insert'), 'nothing is inserted without a valid role');
  });

  test('the roster row is inserted with the requested role', async () => {
    const { client, calls } = makeClient();
    await registerStaffRow({ client, userId: 'u1', displayName: 'Demo Receptionist', role: 'receptionist' });
    const insert = calls.find((c) => c.action === 'insert');
    assert.equal(insert.table, 'staff_members');
    assert.deepEqual(insert.values, { user_id: 'u1', display_name: 'Demo Receptionist', role: 'receptionist' });
    assert.deepEqual(insert.opts, { ignoreDuplicates: true });
  });

  test('idempotent re-run keeps a matching role row without changes', async () => {
    const { client, calls } = makeClient({ staffRows: [{ user_id: 'u1', role: 'receptionist' }] });
    await registerStaffRow({ client, userId: 'u1', displayName: 'Demo Receptionist', role: 'receptionist' });
    assert.ok(!calls.some((c) => c.action === 'update'), 'no silent role rewrite on re-run');
  });

  test('an existing row with a different role is refused, never upgraded or downgraded', async () => {
    const { client, calls } = makeClient({ staffRows: [{ user_id: 'u1', role: 'administrator' }] });
    await assert.rejects(
      () => registerStaffRow({ client, userId: 'u1', displayName: 'X', role: 'receptionist' }),
      /already carries role 'administrator'/,
    );
    assert.ok(!calls.some((c) => c.action === 'update'), 'the stored role is kept as-is');
  });

  test('a missing role argument surfaces the explicit-role requirement even with a working client', async () => {
    const { client } = makeClient();
    // Undefined role must be rejected before any write attempt happens.
    await assert.rejects(
      () => registerStaffRow({ client, userId: 'u2', displayName: 'X', role: undefined }),
      /explicit role 'receptionist' or 'administrator'/,
    );
  });
});

describe('showcase account removal across the configured inboxes', () => {
  test('every configured inbox is removed once, case-insensitively deduplicated', () => {
    assert.deepEqual(
      resolveRemovalEmails({
        legacyEmail: 'a@x.local',
        receptionEmail: 'A@X.local',
        adminEmail: 'b@x.local',
      }),
      ['a@x.local', 'b@x.local'],
    );
    assert.deepEqual(resolveRemovalEmails({}), []);
    assert.deepEqual(
      resolveRemovalEmails({ adminEmail: 'only@x.local' }),
      ['only@x.local'],
    );
  });
});
