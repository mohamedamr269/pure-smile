// Unit tests for the copilot waitlist seam (issue #184): parameter parsing
// for the `prepare_waitlist_draft` and `search_waitlist_entries` tools, the
// permitted status-change vocabulary, and the row mapper that decides which
// waitlist fields the copilot may see.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  isWaitlistStatus,
  normalizeWaitlistDateRange,
  normalizeWaitlistOfferedSlot,
  parseWaitlistDraftParameters,
  parseWaitlistSearchParameters,
  toWaitlistSearchResult,
  waitlistTransitionAllowed,
} from '../../src/lib/copilotWaitlist.ts';

const waitingEntry = () => toWaitlistSearchResult({
  id: '11111111-1111-1111-1111-111111111111',
  patient_record_id: '22222222-2222-2222-2222-222222222222',
  patient_code: 'PSM-0001',
  patient_name: 'Test Patient',
  phone: '+201001234567',
  email: null,
  doctor_slug: 'dr-mariam-ahmed',
  doctor_name_en: 'Dr. Mariam Ahmed',
  services: ['teeth-cleaning'],
  service_names_en: ['Teeth Cleaning'],
  preferred_date_start: '2026-11-20',
  preferred_date_end: '2026-11-25',
  preferred_time_of_day: 'morning',
  notes: 'prefers early slot',
  status: 'waiting',
  offered_slot: null,
  created_at: '2026-11-10T08:00:00Z',
});

const selectedPatient = { id: '22222222-2222-2222-2222-222222222222', patient_code: 'PSM-0001' };

describe('toWaitlistSearchResult row mapper', () => {
  test('maps a full staff RPC row to the permitted scheduling fields', () => {
    const entry = waitingEntry();
    assert.ok(entry);
    assert.deepEqual(Object.keys(entry).sort(), [
      'created_at', 'doctor_name_en', 'doctor_slug', 'email', 'id', 'notes',
      'offered_slot', 'patient_code', 'patient_name', 'patient_record_id',
      'phone', 'preferred_date_end', 'preferred_date_start',
      'preferred_time_of_day', 'service_names_en', 'services', 'status',
    ].sort());
    assert.equal(entry.status, 'waiting');
  });

  test('drops malformed rows and non-staff statuses', () => {
    assert.equal(toWaitlistSearchResult({ id: 'x' }), null);
    assert.equal(toWaitlistSearchResult({ ...waitingEntry(), status: 'mystery' }), null);
    assert.equal(toWaitlistSearchResult({ ...waitingEntry(), phone: 42 }), null);
  });
});

describe('waitlist transitions', () => {
  test('offering is only allowed from waiting', () => {
    assert.equal(waitlistTransitionAllowed('waiting', 'offered'), true);
    assert.equal(waitlistTransitionAllowed('waiting', 'withdrawn'), true);
    assert.equal(waitlistTransitionAllowed('offered', 'withdrawn'), true);
    assert.equal(waitlistTransitionAllowed('offered', 'offered'), false);
    assert.equal(waitlistTransitionAllowed('booked', 'offered'), false);
    assert.equal(waitlistTransitionAllowed('booked', 'withdrawn'), false);
    assert.equal(waitlistTransitionAllowed('expired', 'offered'), false);
    assert.equal(waitlistTransitionAllowed('withdrawn', 'offered'), false);
  });

  test('isWaitlistStatus accepts the five-value vocabulary', () => {
    for (const status of ['waiting', 'offered', 'booked', 'withdrawn', 'expired']) {
      assert.equal(isWaitlistStatus(status), true);
    }
    assert.equal(isWaitlistStatus('pending'), false);
    assert.equal(isWaitlistStatus(null), false);
  });
});

describe('normalizeWaitlistDateRange', () => {
  test('accepts blank or ordered YYYY-MM-DD ranges', () => {
    assert.deepEqual(normalizeWaitlistDateRange(undefined, undefined), { ok: true, value: { start: null, end: null } });
    assert.deepEqual(normalizeWaitlistDateRange('2026-11-01', '2026-11-05'), { ok: true, value: { start: '2026-11-01', end: '2026-11-05' } });
    assert.deepEqual(normalizeWaitlistDateRange('2026-11-01', ''), { ok: true, value: { start: '2026-11-01', end: null } });
  });
  test('rejects malformed or inverted ranges', () => {
    assert.equal(normalizeWaitlistDateRange('01-11-2026', '2026-11-05').ok, false);
    assert.equal(normalizeWaitlistDateRange('2026-11-05', '2026-11-01').ok, false);
    assert.equal(normalizeWaitlistDateRange(20261101, '2026-11-05').ok, false);
  });
});

describe('normalizeWaitlistOfferedSlot', () => {
  test('accepts blank and parseable instants, normalizes to ISO', () => {
    assert.deepEqual(normalizeWaitlistOfferedSlot(undefined), { ok: true, value: null });
    assert.deepEqual(normalizeWaitlistOfferedSlot(''), { ok: true, value: null });
    const parsed = normalizeWaitlistOfferedSlot('2026-11-20T10:00:00+02:00');
    assert.equal(parsed.ok, true);
    assert.equal(new Date(parsed.value).toISOString(), '2026-11-20T08:00:00.000Z');
  });
  test('rejects garbage slots', () => {
    assert.equal(normalizeWaitlistOfferedSlot('next tuesday').ok, false);
    assert.equal(normalizeWaitlistOfferedSlot(42).ok, false);
  });
});

describe('parseWaitlistDraftParameters', () => {
  test('create requires the staff-selected patient', () => {
    const parsed = parseWaitlistDraftParameters(
      { action: 'create', patient_id: selectedPatient.id, doctor: 'dr-mariam-ahmed', services: ['teeth-cleaning'] },
      null,
      null,
    );
    assert.deepEqual(parsed, { ok: false, code: 'select_patient_first' });
    const ok = parseWaitlistDraftParameters(
      { action: 'create', patient_id: selectedPatient.id, doctor: ' dr-mariam-ahmed ', services: [' teeth-cleaning '], notes: 'x' },
      selectedPatient,
      null,
    );
    assert.ok(ok.ok);
    assert.deepEqual(ok.value, {
      action: 'create', patientId: selectedPatient.id, doctor: 'dr-mariam-ahmed',
      services: ['teeth-cleaning'], dateStart: null, dateEnd: null,
      timeOfDay: 'any', notes: 'x',
    });
  });

  test('create rejects unknown, mixed, or invalid fields', () => {
    const base = { action: 'create', patient_id: selectedPatient.id, doctor: 'dr-mariam-ahmed', services: ['teeth-cleaning'] };
    assert.equal(parseWaitlistDraftParameters({ ...base, insurance_id: 'x' }, selectedPatient, null).code, 'unsupported_waitlist_field');
    assert.equal(parseWaitlistDraftParameters({ ...base, status: 'offered' }, selectedPatient, null).code, 'invalid_waitlist_target');
    assert.equal(parseWaitlistDraftParameters({ ...base, doctor: 'a' }, selectedPatient, null).code, 'invalid_doctor');
    assert.equal(parseWaitlistDraftParameters({ ...base, services: [] }, selectedPatient, null).code, 'invalid_services');
    assert.equal(parseWaitlistDraftParameters({ ...base, services: ['teeth-cleaning', 42] }, selectedPatient, null).code, 'invalid_services');
    assert.equal(parseWaitlistDraftParameters({ ...base, preferred_time_of_day: 'noon' }, selectedPatient, null).code, 'invalid_time_of_day');
    assert.equal(parseWaitlistDraftParameters({ ...base, notes: 'x'.repeat(1001) }, selectedPatient, null).code, 'invalid_notes');
    assert.equal(parseWaitlistDraftParameters({ ...base, action: 'delete' }, selectedPatient, null).code, 'invalid_action');
  });

  test('update requires a selected request, valid status, and transition', () => {
    const entry = waitingEntry();
    const base = { action: 'update', request_id: entry.id };
    assert.equal(parseWaitlistDraftParameters(base, selectedPatient, null).code, 'select_waitlist_first');
    assert.equal(parseWaitlistDraftParameters({ ...base, request_id: 'other-id' }, selectedPatient, entry).code, 'select_waitlist_first');
    assert.equal(parseWaitlistDraftParameters({ ...base, status: 'booked' }, selectedPatient, entry).code, 'invalid_status');
    assert.equal(parseWaitlistDraftParameters({ ...base, status: 'offered' }, selectedPatient, entry).code, 'missing_offered_slot');
    assert.equal(parseWaitlistDraftParameters({ ...base, status: 'offered', offered_slot: 'soon' }, selectedPatient, entry).code, 'invalid_offered_slot');
    assert.equal(parseWaitlistDraftParameters({ ...base, status: 'offered', doctor: 'dr-x' }, selectedPatient, entry).code, 'invalid_waitlist_target');

    const offered = parseWaitlistDraftParameters({ ...base, status: 'offered', offered_slot: '2026-11-20T10:00:00Z' }, selectedPatient, entry);
    assert.ok(offered.ok);
    assert.equal(offered.value.offeredSlot, '2026-11-20T10:00:00.000Z');

    const withdrawn = parseWaitlistDraftParameters({ ...base, status: 'withdrawn' }, selectedPatient, entry);
    assert.ok(withdrawn.ok);
    assert.deepEqual(withdrawn.value, { action: 'update', requestId: entry.id, status: 'withdrawn', offeredSlot: null });

    const bookedEntry = toWaitlistSearchResult({ ...waitingEntry(), status: 'booked' });
    assert.equal(parseWaitlistDraftParameters({ ...base, status: 'withdrawn' }, selectedPatient, bookedEntry).code, 'invalid_transition');
  });
});

describe('parseWaitlistSearchParameters', () => {
  test('defaults to an unfiltered latest-first search', () => {
    assert.deepEqual(parseWaitlistSearchParameters({}), { ok: true, value: { query: '', status: 'all', doctor: '', service: '' } });
  });
  test('validates the vocabulary and query length', () => {
    assert.equal(parseWaitlistSearchParameters({ status: 'pending' }).code, 'invalid_status');
    assert.equal(parseWaitlistSearchParameters({ query: 'a' }).code, 'invalid_query');
    assert.equal(parseWaitlistSearchParameters({ query: 'x'.repeat(101) }).code, 'invalid_query');
    assert.equal(parseWaitlistSearchParameters({ evil: true }).code, 'unsupported_waitlist_field');
    assert.equal(parseWaitlistSearchParameters({ query: 5 }).code, 'invalid_search');
    const ok = parseWaitlistSearchParameters({ query: 'PSM-0001', status: 'waiting', doctor: 'dr-mariam-ahmed', service: 'teeth-cleaning' });
    assert.ok(ok.ok);
    assert.equal(ok.value.status, 'waiting');
  });
});
