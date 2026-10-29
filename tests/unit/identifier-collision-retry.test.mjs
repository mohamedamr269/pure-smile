import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const patientMigration = readFileSync(
  new URL('../../supabase/migrations/20261029120000_readable_patient_ids.sql', import.meta.url),
  'utf8',
);
const bookingMigration = readFileSync(
  new URL('../../supabase/migrations/20261029130000_readable_booking_references.sql', import.meta.url),
  'utf8',
);

const functionBody = (sql, name) => {
  const start = sql.toLowerCase().indexOf(`create or replace function public.${name}(`);
  assert.notEqual(start, -1, `expected generator function public.${name}`);
  const bodyStart = sql.indexOf('as $$', start) + 'as $$'.length;
  const bodyEnd = sql.indexOf('$$;', bodyStart);
  assert.ok(bodyStart >= 'as $$'.length && bodyEnd > bodyStart, `expected a SQL body for public.${name}`);
  return sql.slice(bodyStart, bodyEnd);
};

const assertCollisionRetry = (body, table, column, candidate) => {
  assert.match(body, /loop\s+v_attempt\s*:=\s*v_attempt\s*\+\s*1/i, 'generation retries in a bounded loop');
  assert.match(body, /if v_attempt > greatest\(coalesce\(p_attempts/i, 'the retry count is bounded');
  assert.match(body, /pg_advisory_xact_lock\([^;]+\)/i, 'same-candidate generation is serialized');
  assert.match(
    body,
    new RegExp(`exit when not exists\\s*\\([\\s\\S]*?from public\\.${table} where ${column} = ${candidate}\\s*\\)`, 'i'),
    'the generator retries when the candidate already exists',
  );
}

test('Patient ID generator serializes collisions and retries existing codes', () => {
  assertCollisionRetry(functionBody(patientMigration, 'generate_patient_code'), 'patient_records', 'patient_code', 'v_code');
});

test('Booking ID generator serializes collisions and retries existing references', () => {
  assertCollisionRetry(functionBody(bookingMigration, 'generate_booking_reference'), 'appointments', 'booking_reference', 'v_reference');
});
