// Unit tests for the staff appointment roster's pure helpers (issue #28):
// bounded server pagination math used by the rendered roster pages.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampRosterPage,
  isBookingReferenceCandidate,
  isPatientIdCandidate,
  normalizePhone,
  rosterTotalPages,
  STAFF_ROSTER_PAGE_SIZE,
} from '../../src/lib/patientRecords.ts';

describe('staff appointment roster helper unit tests (issue #28)', () => {
  describe('bounded pagination helpers', () => {
    test('default page size is a bounded server page (not the full history)', () => {
      assert.equal(STAFF_ROSTER_PAGE_SIZE, 20);
    });

    test('rosterTotalPages counts full and partial pages', () => {
      assert.equal(rosterTotalPages(0), 1);
      assert.equal(rosterTotalPages(1), 1);
      assert.equal(rosterTotalPages(20), 1);
      assert.equal(rosterTotalPages(21), 2);
      assert.equal(rosterTotalPages(40), 2);
      assert.equal(rosterTotalPages(41), 3);
    });

    test('clampRosterPage keeps valid pages and floors nonsense', () => {
      assert.equal(clampRosterPage(-3, 100), 0);
      assert.equal(clampRosterPage(0, 100), 0);
      assert.equal(clampRosterPage(2.7, 100), 2);
      assert.equal(clampRosterPage(Number.NaN, 100), 0);
    });

    test('clampRosterPage snaps an overshooting page back to the last page', () => {
      // After filters shrink the result grid, a pager drilled to page 4 with
      // only 2 pages of rows must land on page 2 (index 1), never a gap.
      assert.equal(clampRosterPage(4, 45), 2);
      assert.equal(clampRosterPage(2, 40), 1);
      assert.equal(clampRosterPage(0, 0), 0);
    });

    test('clampRosterPage honors a custom page size', () => {
      assert.equal(clampRosterPage(9, 25, 5), 4);
      assert.equal(rosterTotalPages(25, 5), 5);
    });
  });

  describe('partial-field search classification still matches the roster RPC', () => {
    test('placeholder fragments classify as booking-ID/patient-ID candidates', () => {
      assert.ok(isBookingReferenceCandidate('7KQ2'));
      assert.ok(!isBookingReferenceCandidate('7'), 'single characters cannot flood results');
      assert.ok(isPatientIdCandidate('P7K9Q2'));
    });

    test('phone fragments normalize +20 and 0 forms alike', () => {
      assert.equal(normalizePhone('+20 123 456'), '0123456');
      assert.equal(normalizePhone('0123 456'), '0123456');
    });
  });
});
