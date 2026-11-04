// Static fail-closed audit of the #69 administrator RPCs (issue #69 review).
//
// Every SECURITY DEFINER function granted EXECUTE to `authenticated` must
// return `forbidden` as its FIRST executable statement unless
// public.is_clinic_administrator() passes — a SECURITY DEFINER body that
// validates inputs or mutates before (or without) that check would let any
// valid JWT (receptionist, patient) bypass the Edge Function by calling the
// RPC directly through PostgREST. This reads the migration file itself, so
// the guard runs everywhere `npm run test:unit` runs, with no database.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

const MIGRATION = new URL(
  '../../supabase/migrations/20261104150000_admin_doctor_service_schedule_api.sql',
  import.meta.url
);
const sql = readFileSync(fileURLToPath(MIGRATION), 'utf8');

const DEFINITION =
  /create or replace function\s+(public\.\w+)\s*\(([\s\S]*?)\)([\s\S]*?)as\s*\$\$([\s\S]*?)\$\$/g;
const GRANT = /grant execute on function\s+(public\.\w+)\s*\(/g;

const definitions = [];
{
  let match;
  while ((match = DEFINITION.exec(sql)) !== null) {
    const [, name, args, preamble, body] = match;
    const language = /language\s+(plpgsql|sql)/.exec(preamble)?.[1] ?? null;
    const security = /security\s+(definer|invoker)/.exec(preamble)?.[1] ?? null;
    const beginMatch = /\bbegin\b/.exec(body);
    const firstStatement = beginMatch === null
      ? body.trimStart()
      : body.slice(beginMatch.index + 5).trimStart();
    definitions.push({ name, args, language, security, body, firstStatement });
  }
}

// Names granted EXECUTE to authenticated — one line per granted RPC.
const grantedNames = new Set();
{
  let match;
  while ((match = GRANT.exec(sql)) !== null) {
    grantedNames.add(match[1]);
  }
}
const definitionByName = new Map(definitions.map((d) => [d.name, d]));
const isAdminCheckFirst = (definition) =>
  /^if not public\.is_clinic_administrator\(\)/.test(definition.firstStatement);

// Every granted-and-definable RPC must fail closed FIRST.
test('every authenticated-executable SECURITY DEFINER RPC starts with the admin role check', () => {
  assert.ok(definitionByName.size > 0, 'migration must contain RPC definitions');
  for (const name of grantedNames) {
    const definition = definitionByName.get(name);
    assert.ok(definition, `${name} is granted but has no definition in the migration`);
    assert.equal(definition.security, 'definer', `${name} must be SECURITY DEFINER`);
    assert.equal(definition.language, 'plpgsql', `${name} must check the role before any statement`);
    assert.ok(
      isAdminCheckFirst(definition),
      `${name} must return forbidden via is_clinic_administrator() as its first statement `
        + `(found: ${definition.firstStatement.slice(0, 60).replace(/\s+/g, ' ')})`,
    );
  }
});

// The exact RPC named in the issue #69 review — the one that deletes a
// schedule exception — is called out explicitly so a silent regression in it
// is an unambiguous test failure, not just an aggregate count.
test('admin_delete_schedule_exception refuses non-administrators before its DELETE', () => {
  const definition = definitionByName.get('public.admin_delete_schedule_exception');
  assert.ok(definition, 'the schedule-exception delete RPC must exist');
  assert.equal(definition.security, 'definer');
  assert.ok(grantedNames.has('public.admin_delete_schedule_exception'));
  assert.ok(isAdminCheckFirst(definition));
});

// Names granted to executable-by-any-JWT roles must be exactly the 15
// administrator API RPCs; they arrive or disappear with review implications,
// so pin the full roster here.
test('exactly the 15 administrator API RPCs are EXECUTE-granted to authenticated', () => {
  const expected = [
    'admin_list_doctors',
    'admin_create_doctor',
    'admin_update_doctor',
    'admin_list_services',
    'admin_create_service',
    'admin_update_service',
    'admin_list_doctor_services',
    'admin_add_doctor_service',
    'admin_delete_doctor_service',
    'admin_list_weekly_hours',
    'admin_add_weekly_hours',
    'admin_delete_weekly_hours',
    'admin_list_schedule_exceptions',
    'admin_set_schedule_exception',
    'admin_delete_schedule_exception',
  ].map((name) => `public.${name}`).sort();
  assert.deepEqual([...grantedNames].sort(), expected);
});

// Internal helpers must never silently become callable by a JWT: every
// SECURITY DEFINER function WITHOUT a grant must carry an explicit revoke
// from authenticated.
test(
  'every SECURITY DEFINER function without a grant is explicitly revoked from authenticated',
  () => {
    for (const definition of definitions) {
      if (definition.security !== 'definer') continue;
      if (grantedNames.has(definition.name)) continue;
      const revoke = new RegExp(
        `revoke execute on function\\s+${definition.name.replace('.', '\\.')}\\s*\\([^)]*\\)[\\s\\S]{0,80}?authenticated`,
        'm'
      );
      assert.ok(
        revoke.test(sql),
        `${definition.name} is SECURITY DEFINER without a grant; it must be explicitly `
          + 'revoked from authenticated so it stays an internal seam only',
      );
    }
  }
);
