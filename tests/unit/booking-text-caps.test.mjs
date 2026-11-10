// Unit tests for the booking free-text cap mirror (issue #114, from lead #101).
//
// The schema CHECKs (appointments.full_name 2–160, appointments.notes ≤ 5000,
// mirroring the sibling contact_messages policy) and the client `maxLength`
// values on the booking form are ONE contract: the client must never let a
// patient type past what the schema accepts, and the schema is the enforcing
// layer when the RPC is called directly (the RPC keeps minimum-only
// validation by design).
//
// These tests read the two sources and assert the numbers stay in lockstep.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8');

const BOOKING_TSX = read(join('src', 'pages', 'Booking.tsx'));
const CAPS_MIGRATION = read(join('supabase', 'migrations', '20261110120000_appointment_text_caps.sql'));

const count = (haystack, needle) => haystack.split(needle).length - 1;

describe('booking free-text cap mirror (#114)', () => {
  test('notes textarea mirrors the 5000-char schema cap', () => {
    assert.match(
      CAPS_MIGRATION,
      /appointments_notes_length[\s\S]*length\(btrim\(notes\)\) <= 5000/,
      'the schema notes cap must stay 5000 (sibling message policy)',
    );
    assert.ok(
      BOOKING_TSX.includes('<textarea') && BOOKING_TSX.includes('maxLength={5000}'),
      'the booking form must carry maxLength={5000} on the notes textarea',
    );
    // Exactly one notes textarea exists, so exactly one 5000 cap is expected.
    assert.equal(count(BOOKING_TSX, 'maxLength={5000}'), 1);
  });

  test('full-name input mirrors the 160-char schema upper cap', () => {
    assert.match(
      CAPS_MIGRATION,
      /appointments_full_name_length[\s\S]*length\(btrim\(full_name\)\) between 2 and 160/,
      'the schema name cap must stay 2–160 (sibling full_name policy)',
    );
    assert.ok(
      BOOKING_TSX.includes('maxLength={160}'),
      'the booking full-name input must carry maxLength={160}',
    );
    assert.equal(count(BOOKING_TSX, 'maxLength={160}'), 1);
  });
});
