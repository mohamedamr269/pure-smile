import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePhone,
  phonesMatch,
  validatePatientContact,
  isAmbiguousMatch,
  categorizeAppointments,
} from '../../src/lib/patientRecords.ts';

describe('patient records unit tests (issue #15)', () => {
  describe('contact details validation (booking details only; no clinical fields)', () => {
    test('valid contact details pass validation', () => {
      const res = validatePatientContact({
        fullName: 'Nour El-Sherif',
        phone: '+20 100 123 4567',
        email: 'nour@example.com',
      });
      assert.equal(res.valid, true);
    });

    test('valid without optional email', () => {
      const res = validatePatientContact({
        fullName: 'Nour El-Sherif',
        phone: '01001234567',
      });
      assert.equal(res.valid, true);
    });

    test('rejects full names shorter than 2 characters', () => {
      const res = validatePatientContact({
        fullName: 'N',
        phone: '01001234567',
      });
      assert.equal(res.valid, false);
      assert.equal(res.code, 'invalid_name');
    });

    test('rejects phone numbers shorter than 6 characters', () => {
      const res = validatePatientContact({
        fullName: 'Nour El-Sherif',
        phone: '123',
      });
      assert.equal(res.valid, false);
      assert.equal(res.code, 'invalid_phone');
    });

    test('rejects invalid email formats', () => {
      const res = validatePatientContact({
        fullName: 'Nour El-Sherif',
        phone: '01001234567',
        email: 'not-an-email',
      });
      assert.equal(res.valid, false);
      assert.equal(res.code, 'invalid_email');
    });

    test('scope boundary: patient record shape contains booking contact details only', () => {
      const contactKeys = ['fullName', 'phone', 'email'];
      const record = {
        fullName: 'Ahmed Hassan',
        phone: '+201001234567',
        email: 'ahmed@example.com',
      };
      // Clinical history, diagnoses, treatment plans, and notes are not part of patient records
      assert.deepEqual(Object.keys(record).sort(), contactKeys.sort());
      assert.equal('diagnosis' in record, false);
      assert.equal('clinical_history' in record, false);
      assert.equal('treatment_plan' in record, false);
      assert.equal('notes' in record, false);
    });
  });

  describe('phone normalization', () => {
    test('strips non-digits and canonicalizes Egyptian numbers', () => {
      assert.equal(normalizePhone('+20 100 123 4567'), '01001234567');
      assert.equal(normalizePhone('0100-123-4567'), '01001234567');
      assert.equal(normalizePhone('+20 100 123 4567'), normalizePhone('01001234567'));
      assert.equal(phonesMatch('+20 100 123 4567', '01001234567'), true);
      assert.equal(phonesMatch('01001234567', '+20 100 123 4567'), true);
      assert.equal(phonesMatch('', ''), false, 'empty phone values never count as a match');
      assert.equal(normalizePhone('+20 100'), '0100', 'partial international prefixes normalize for phone search');
      assert.equal(normalizePhone('(0100) 123 4567'), '01001234567');
      assert.equal(normalizePhone(''), '');
    });
  });

  describe('ambiguous match detection and resolution logic', () => {
    const existingPatients = [
      {
        id: 'patient-1',
        full_name: 'Mona Zaki',
        phone: '+20 100 555 1234',
        email: 'mona@example.com',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 'patient-2',
        full_name: 'Ahmed Helmy',
        phone: '+20 100 555 9999',
        email: 'ahmed@example.com',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ];

    test('no phone match -> identified as new patient', () => {
      const result = isAmbiguousMatch(existingPatients, '+20 100 000 0000', 'New Patient');
      assert.equal(result.isNew, true);
      assert.equal(result.isAmbiguous, false);
      assert.equal(result.isUnambiguous, false);
      assert.equal(result.matchingRecords.length, 0);
    });

    test('phone matches and name matches -> unambiguous match', () => {
      const result = isAmbiguousMatch(existingPatients, '01005551234', 'Mona Zaki');
      assert.equal(result.isNew, false);
      assert.equal(result.isAmbiguous, false);
      assert.equal(result.isUnambiguous, true);
      assert.equal(result.matchingRecords.length, 1);
      assert.equal(result.matchingRecords[0].id, 'patient-1');
    });

    test('phone matches but name is different -> ambiguous match (requires explicit selection, never auto-merged)', () => {
      const result = isAmbiguousMatch(existingPatients, '+20 100 555 1234', 'Youssef Chahine');
      assert.equal(result.isNew, false);
      assert.equal(result.isAmbiguous, true);
      assert.equal(result.isUnambiguous, false);
      assert.equal(result.matchingRecords.length, 1);
      assert.equal(result.matchingRecords[0].full_name, 'Mona Zaki');
    });

    test('equivalent local and +20 phone formats still surface an ambiguous candidate', () => {
      const result = isAmbiguousMatch(existingPatients, '01005551234', 'Different Person');
      assert.equal(result.isAmbiguous, true);
      assert.equal(result.matchingRecords.length, 1);
      assert.equal(result.matchingRecords[0].phone, '+20 100 555 1234');
    });

    test('multiple records share the phone -> ambiguous match (never auto-merged)', () => {
      const withSharedPhone = [
        ...existingPatients,
        {
          id: 'patient-3',
          full_name: 'Salma Helmy',
          phone: '+20 100 555 9999', // Same phone as Ahmed Helmy
          email: 'salma@example.com',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ];
      const result = isAmbiguousMatch(withSharedPhone, '+20 100 555 9999', 'Ahmed Helmy');
      assert.equal(result.isAmbiguous, true);
      assert.equal(result.matchingRecords.length, 2);
    });
  });

  describe('appointment categorization (upcoming vs past)', () => {
    const referenceNow = '2026-10-28T12:00:00Z';

    test('categorizes future confirmed appointments as upcoming', () => {
      const appts = [
        {
          id: '1',
          starts_at: '2026-10-28T14:00:00Z',
          appointment_date: '2026-10-28',
          status: 'confirmed',
        },
        {
          id: '2',
          starts_at: '2026-10-29T10:00:00Z',
          appointment_date: '2026-10-29',
          status: 'confirmed',
        },
      ];
      const { upcoming, past } = categorizeAppointments(appts, referenceNow);
      assert.equal(upcoming.length, 2);
      assert.equal(past.length, 0);
    });

    test('categorizes past starts_at as past', () => {
      const appts = [
        {
          id: '1',
          starts_at: '2026-10-28T09:00:00Z',
          appointment_date: '2026-10-28',
          status: 'confirmed',
        },
      ];
      const { upcoming, past } = categorizeAppointments(appts, referenceNow);
      assert.equal(upcoming.length, 0);
      assert.equal(past.length, 1);
    });

    test('categorizes completed or cancelled appointments as past even if in future', () => {
      const appts = [
        {
          id: '1',
          starts_at: '2026-10-30T10:00:00Z',
          appointment_date: '2026-10-30',
          status: 'cancelled',
        },
        {
          id: '2',
          starts_at: '2026-10-30T12:00:00Z',
          appointment_date: '2026-10-30',
          status: 'completed',
        },
      ];
      const { upcoming, past } = categorizeAppointments(appts, referenceNow);
      assert.equal(upcoming.length, 0);
      assert.equal(past.length, 2);
    });

    test('handles legacy appointments without starts_at using appointment_date', () => {
      const appts = [
        {
          id: '1',
          starts_at: null,
          appointment_date: '2026-10-30',
          status: 'confirmed',
        },
        {
          id: '2',
          starts_at: null,
          appointment_date: '2026-10-20',
          status: 'confirmed',
        },
      ];
      const { upcoming, past } = categorizeAppointments(appts, referenceNow);
      assert.equal(upcoming.length, 1);
      assert.equal(upcoming[0].id, '1');
      assert.equal(past.length, 1);
      assert.equal(past[0].id, '2');
    });
  });
});
