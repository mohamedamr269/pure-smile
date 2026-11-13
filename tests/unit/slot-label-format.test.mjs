// Unit tests for the rendered slot-label contract (regression guard for the
// schedule-to-booking integration suite).
//
// `formatSlotLabel` (src/lib/onlineBooking.ts) is the single seam every
// patient/staff surface uses to display appointment times. The committed
// display contract is a Cairo-local 12-hour clock time — the way patients
// say times ("1:00 م" in Arabic, "1:00 PM" in English). Since issue #166 the
// availability API itself returns that same 12-hour `h:mm AM/PM` label;
// legacy rows may still carry 24-hour 'HH:MM' or padded 'HH12:MI AM' text,
// so every historical shape stays displayable. These tests pin that
// contract so a future display change fails here first instead of silently
// breaking the rendered-slot integration suite.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// `src/lib/onlineBooking.ts` uses Vite-style extensionless relative imports
// ('./supabase'), which Node's ESM resolver cannot resolve on its own. This
// hook retries a failed relative specifier with a `.ts` extension — the
// module-resolution behavior Vite provides at build time — and keeps the
// original error otherwise.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const retryable = error?.code === 'ERR_MODULE_NOT_FOUND'
        && (specifier.startsWith('./') || specifier.startsWith('../'))
        && !/\.[cm]?[jt]s$/.test(specifier);
      if (retryable) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { formatSlotLabel } = await import('../../src/lib/onlineBooking.ts');

describe('formatSlotLabel: rendered slots are Cairo-local 12-hour times', () => {
  test('24-hour server labels are converted to 12-hour English display', () => {
    assert.equal(formatSlotLabel('09:15', 'en'), '9:15 AM');
    assert.equal(formatSlotLabel('9:00', 'en'), '9:00 AM');
    assert.equal(formatSlotLabel('17:45', 'en'), '5:45 PM');
    assert.equal(formatSlotLabel('23:59', 'en'), '11:59 PM');
    assert.equal(formatSlotLabel(' 09:00 ', 'en'), '9:00 AM', 'surrounding whitespace is trimmed');
  });

  test('Arabic display uses the ص/م markers patients read naturally', () => {
    assert.equal(formatSlotLabel('09:15', 'ar'), '9:15 ص');
    assert.equal(formatSlotLabel('17:45', 'ar'), '5:45 م');
    assert.equal(formatSlotLabel('13:30', 'ar'), '1:30 م');
  });

  test('legacy 12-hour stamped values are normalized, not double-shifted', () => {
    assert.equal(formatSlotLabel('09:00 AM', 'en'), '9:00 AM');
    assert.equal(formatSlotLabel('05:30 PM', 'en'), '5:30 PM');
    assert.equal(formatSlotLabel('12:15 PM', 'ar'), '12:15 م', '12 PM stays noon');
    assert.equal(formatSlotLabel('12:00 AM', 'en'), '12:00 AM', '12 AM stays midnight');
  });

  test('the availability API shape since issue #166 (h:mm AM/PM) is displayable in both languages', () => {
    assert.equal(formatSlotLabel('3:30 PM', 'en'), '3:30 PM', 'English display is already in this shape');
    assert.equal(formatSlotLabel('9:05 AM', 'en'), '9:05 AM');
    assert.equal(formatSlotLabel('12:00 PM', 'en'), '12:00 PM', 'noon is preserved');
    assert.equal(formatSlotLabel('3:30 PM', 'ar'), '3:30 م', 'Arabic swaps only the marker');
    assert.equal(formatSlotLabel('11:45 AM', 'ar'), '11:45 ص');
  });

  test('the language argument selects the marker, not the arithmetic', () => {
    for (const label of ['09:00', '9:45', '17:45', '05:30 PM']) {
      assert.notEqual(formatSlotLabel(label, 'ar'), formatSlotLabel(label, 'en'), 'markers differ');
      assert.match(formatSlotLabel(label, 'en'), /^\d{1,2}:\d{2} (AM|PM)$/);
      assert.match(formatSlotLabel(label, 'ar'), /^\d{1,2}:\d{2} (ص|م)$/);
    }
  });

  test('out-of-range input is returned unchanged, never coerced', () => {
    assert.equal(formatSlotLabel('25:00', 'en'), '25:00');
    assert.equal(formatSlotLabel('13:00 AM', 'en'), '13:00 AM', '13 o’clock with a period is not a valid 12h time');
    assert.equal(formatSlotLabel('0:00 AM', 'en'), '0:00 AM', 'hour zero with a period is not a valid 12h time');
    assert.equal(formatSlotLabel('not-a-time', 'en'), 'not-a-time');
  });
});
